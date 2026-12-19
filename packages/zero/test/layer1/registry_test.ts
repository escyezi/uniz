import { describe, expect, test } from "bun:test";
import { defineService } from "../../src/layer0/service.ts";
import { createServiceRegistry } from "../../src/layer1/registry.ts";
import type { DepSnapshot } from "../../src/layer1/validate.ts";
import { expectZeroError } from "./test_helpers.ts";

describe("layer1 service registry", () => {
  test("enforces monotonic phase transitions (writable -> frozen -> cleared and writable -> cleared)", () => {
    const reg = createServiceRegistry();
    expect(reg.phase()).toBe("writable");

    reg.freeze();
    expect(reg.phase()).toBe("frozen");
    expectZeroError(() => reg.freeze(), "INVALID_PHASE");

    reg.clear();
    expect(reg.phase()).toBe("cleared");
    // clear() is idempotent; freeze() after clear() is rejected.
    reg.clear();
    expect(reg.phase()).toBe("cleared");
    expectZeroError(() => reg.freeze(), "INVALID_PHASE");

    // Direct writable -> cleared transition.
    const reg2 = createServiceRegistry();
    reg2.clear();
    expect(reg2.phase()).toBe("cleared");
    expectZeroError(() => reg2.freeze(), "INVALID_PHASE");
  });

  test("bind preserves falsy values and rejects undefined, duplicates, and non-writable phases", () => {
    const reg = createServiceRegistry();

    const falsyCases: ReadonlyArray<readonly [string, unknown]> = [
      ["val:null", null],
      ["val:false", false],
      ["val:zero", 0],
      ["val:neg-zero", -0],
      ["val:empty", ""],
      ["val:nan", Number.NaN],
      ["val:bigint", 0n],
    ];
    const services = falsyCases.map(([id, value]) => ({
      svc: defineService<unknown>(id),
      id,
      value,
    }));

    for (const item of services) {
      reg.bind({
        service: item.svc,
        serviceId: item.id,
        pluginId: "core",
        value: item.value,
      });
    }

    // Undefined value is rejected without polluting the registry.
    const undefSvc = defineService<unknown>("val:undef");
    const undefErr = expectZeroError(
      () =>
        reg.bind({
          service: undefSvc,
          serviceId: undefSvc.id,
          pluginId: "core",
          value: undefined,
        }),
      "INVALID_SERVICE_VALUE",
    );
    expect(undefErr.details).toEqual({
      serviceId: "val:undef",
      pluginId: "core",
    });

    // Duplicate object reference and same-id different-reference are rejected without overwriting.
    const dupRefErr = expectZeroError(
      () =>
        reg.bind({
          service: services[0]!.svc,
          serviceId: services[0]!.id,
          pluginId: "other",
          value: "override",
        }),
      "DUPLICATE_SERVICE",
    );
    expect(dupRefErr.message).toContain('plugin "core"');
    expect(dupRefErr.details).toEqual({
      serviceId: services[0]!.id,
      pluginId: "other",
      existingPluginId: "core",
      sameReference: true,
    });

    const forgedSameId = defineService<unknown>(services[0]!.id);
    const dupIdErr = expectZeroError(
      () =>
        reg.bind({
          service: forgedSameId,
          serviceId: forgedSameId.id,
          pluginId: "other",
          value: "override",
        }),
      "DUPLICATE_SERVICE",
    );
    expect(dupIdErr.message).toContain("different ServiceDefinition reference");
    expect(dupIdErr.message).toContain('plugin "core"');
    expect(dupIdErr.details).toEqual({
      serviceId: forgedSameId.id,
      pluginId: "other",
      existingPluginId: "core",
      sameReference: false,
    });

    // Freeze and verify every falsy value is preserved with Object.is semantics.
    reg.freeze();
    for (const item of services) {
      expect(Object.is(reg.getRequired(item.svc, "test"), item.value)).toBe(
        true,
      );
      expect(Object.is(reg.getOptional(item.svc, "test"), item.value)).toBe(
        true,
      );
    }
    expect(reg.getOptional(undefSvc, "test")).toBeUndefined();

    // bind() rejected in frozen and cleared phases.
    const lateSvc = defineService<string>("val:late");
    expectZeroError(
      () =>
        reg.bind({
          service: lateSvc,
          serviceId: lateSvc.id,
          pluginId: "late",
          value: "x",
        }),
      "INVALID_PHASE",
    );

    reg.clear();
    expectZeroError(
      () =>
        reg.bind({
          service: lateSvc,
          serviceId: lateSvc.id,
          pluginId: "late",
          value: "x",
        }),
      "INVALID_PHASE",
    );
  });

  test("snapshotDeps builds frozen reference-isolated bags including special keys and rejects cleared registry", () => {
    const reg = createServiceRegistry();
    const svcA = defineService<string>("core:a");
    const forgedA = defineService<string>("core:a");
    const svcMissing = defineService<string>("core:missing");

    reg.bind({
      service: svcA,
      serviceId: svcA.id,
      pluginId: "core",
      value: "alpha",
    });

    const emptyBag = reg.snapshotDeps([]);
    expect(emptyBag).toEqual({});
    expect(Object.isFrozen(emptyBag)).toBe(true);

    const depSnapshot: DepSnapshot = [
      ["a", { ref: svcA, id: svcA.id }],
      ["forged", { ref: forgedA, id: forgedA.id }],
      ["missing", { ref: svcMissing, id: svcMissing.id }],
      ["__proto__", { ref: svcA, id: svcA.id }],
      ["constructor", { ref: svcA, id: svcA.id }],
      ["toString", { ref: svcA, id: svcA.id }],
    ];

    const bagInWritable = reg.snapshotDeps(depSnapshot);
    expect(Object.isFrozen(bagInWritable)).toBe(true);
    expect(Object.getPrototypeOf(bagInWritable)).toBe(Object.prototype);
    expect(bagInWritable.a).toBe("alpha");
    expect(Object.hasOwn(bagInWritable, "forged")).toBe(true);
    expect(bagInWritable.forged).toBeUndefined();
    expect(Object.hasOwn(bagInWritable, "missing")).toBe(true);
    expect(bagInWritable.missing).toBeUndefined();
    expect(
      Object.getOwnPropertyDescriptor(bagInWritable, "__proto__")?.value,
    ).toBe("alpha");
    expect(
      Object.getOwnPropertyDescriptor(bagInWritable, "constructor")?.value,
    ).toBe("alpha");
    expect(
      Object.getOwnPropertyDescriptor(bagInWritable, "toString")?.value,
    ).toBe("alpha");

    // Still works while frozen.
    reg.freeze();
    const bagInFrozen = reg.snapshotDeps(depSnapshot);
    expect(bagInFrozen.a).toBe("alpha");
    expect(Object.isFrozen(bagInFrozen)).toBe(true);

    // Rejected once cleared.
    reg.clear();
    expectZeroError(() => reg.snapshotDeps([]), "INVALID_PHASE");
    expectZeroError(() => reg.snapshotDeps(depSnapshot), "INVALID_PHASE");
  });

  test("getRequired and getOptional enforce frozen phase, validate descriptors, and distinguish missing vs same-id ref mismatch", () => {
    const reg = createServiceRegistry();
    const svc = defineService<string>("core:db");
    const forged = defineService<string>("core:db");
    const unknown = defineService<string>("core:unknown");

    reg.bind({
      service: svc,
      serviceId: svc.id,
      pluginId: "db-plugin",
      value: "db-instance",
    });

    // Blocked while writable (phase check runs before service validation).
    expectZeroError(() => reg.getRequired(svc, "ctx"), "INVALID_PHASE");
    expectZeroError(() => reg.getOptional(svc, "ctx"), "INVALID_PHASE");
    expectZeroError(() => reg.getRequired(null, "ctx"), "INVALID_PHASE");

    reg.freeze();

    // Validates service descriptor shape in frozen phase.
    expectZeroError(() => reg.getRequired(null, "ctx"), "INVALID_ARGUMENT");
    expectZeroError(
      () => reg.getOptional(defineService(" bad "), "ctx"),
      "INVALID_ARGUMENT",
    );

    expect(reg.getRequired<string>(svc, "ctx")).toBe("db-instance");
    expect(reg.getOptional<string>(svc, "ctx")).toBe("db-instance");
    expect(reg.getOptional<string>(forged, "ctx")).toBeUndefined();
    expect(reg.getOptional<string>(unknown, "ctx")).toBeUndefined();

    const plainMissing = expectZeroError(
      () => reg.getRequired(unknown, "host.use()"),
      "SERVICE_NOT_FOUND",
    );
    expect(plainMissing.message).toContain("host.use()");
    expect(plainMissing.message).toContain("core:unknown");
    expect(plainMissing.message).toContain("has no static provider");
    expect(plainMissing.details).toEqual({
      serviceId: "core:unknown",
      context: "host.use()",
    });

    const refMismatch = expectZeroError(
      () => reg.getRequired(forged, "host.use()"),
      "SERVICE_NOT_FOUND",
    );
    expect(refMismatch.message).toContain(
      "another ServiceDefinition with the same id",
    );
    expect(refMismatch.message).toContain('plugin "db-plugin"');
    expect(refMismatch.details).toEqual({
      serviceId: "core:db",
      context: "host.use()",
      sameIdProviderPluginId: "db-plugin",
    });

    // Blocked once cleared.
    reg.clear();
    expectZeroError(() => reg.getRequired(svc, "ctx"), "INVALID_PHASE");
    expectZeroError(() => reg.getOptional(svc, "ctx"), "INVALID_PHASE");
  });

  test("listServices returns empty while writable or cleared and deeply frozen metadata in bind order while frozen", () => {
    const reg = createServiceRegistry();
    const svcA = defineService<string>("core:a");
    const svcB = defineService<string>("core:b");

    expect(reg.listServices()).toEqual([]);
    expect(Object.isFrozen(reg.listServices())).toBe(true);

    reg.bind({ service: svcA, serviceId: svcA.id, pluginId: "p1", value: "a" });
    reg.bind({ service: svcB, serviceId: svcB.id, pluginId: "p2", value: "b" });
    // Writable phase hides uncommitted bindings.
    expect(reg.listServices()).toEqual([]);

    reg.freeze();
    const frozenList = reg.listServices();
    expect(frozenList).toEqual([
      { serviceId: "core:a", pluginId: "p1" },
      { serviceId: "core:b", pluginId: "p2" },
    ]);
    expect(Object.isFrozen(frozenList)).toBe(true);
    for (const item of frozenList) {
      expect(Object.isFrozen(item)).toBe(true);
    }

    reg.clear();
    expect(reg.listServices()).toEqual([]);

    // Empty frozen registry also returns frozen empty list.
    const emptyReg = createServiceRegistry();
    emptyReg.freeze();
    expect(emptyReg.listServices()).toEqual([]);
    expect(Object.isFrozen(emptyReg.listServices())).toBe(true);
  });
});
