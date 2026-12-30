import { expect, test } from "bun:test";
import { auditMigration } from "../vm/migration";

test("an incomplete image never grants migration or invents ZFS compatibility", () => {
  const report = auditMigration("arch\tx86_64\ndriver\tigc\nservice\tsmbd\nfeature\tclone\tactive\nfeature\tx\tenabled\npv\tdata\t/local\tDelete\t/\nsnapshots\t0\n",
    {architecture:"x86_64", drivers:["igc"], features:[]});
  expect(report.authorizesWrites).toBe(false);
  expect(report.findings.map(f => f.status)).toEqual(["present","present","unknown","blocked","unknown","unknown","blocked","unknown"]);
  expect(report.findings[5].evidence).toContain("/local");
});

test("bad input fails and wrong architecture blocks", () => {
  for (const s of ["", "arch\tx86_64\narch\tx86_64", "arch\tx86_64\nrun\tcommand"]) {
    expect(() => auditMigration(s, {architecture:"x86_64"})).toThrow();
  }
  expect(() => auditMigration("arch\tx86_64", {architecture:"x86_64", services:"smbd"})).toThrow();
  expect(auditMigration("arch\tx86_64", {architecture:"aarch64"}).findings[0].status).toBe("blocked");
});
