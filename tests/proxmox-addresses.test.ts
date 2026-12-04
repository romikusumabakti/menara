import { describe, expect, it } from "vitest";
import {
  addressCandidates,
  configAddresses,
  nameGuess,
} from "@/lib/proxmox/addresses";

describe("configAddresses", () => {
  it("reads a qemu cloud-init ipconfig with a gateway", () => {
    expect(
      configAddresses("qemu", { ipconfig0: "ip=10.0.0.12/24,gw=10.0.0.1" })
    ).toEqual(["10.0.0.12"]);
  });

  it("reads an lxc net0 ip", () => {
    expect(
      configAddresses("lxc", {
        net0: "name=eth0,bridge=vmbr0,ip=10.0.0.20/24,gw=10.0.0.1",
      })
    ).toEqual(["10.0.0.20"]);
  });

  it("ignores dhcp, ip6 and other keys", () => {
    expect(
      configAddresses("lxc", {
        net0: "name=eth0,ip=dhcp,ip6=auto",
        net1: "name=eth1,ip6=fd00::5/64",
        ipconfig0: "ip=10.0.0.9/24",
        memory: 512,
      })
    ).toEqual([]);
    expect(
      configAddresses("qemu", {
        ipconfig0: "ip=dhcp",
        net0: "virtio=AA,ip=10.0.0.9/24",
      })
    ).toEqual([]);
  });

  it("collects two NICs in index order", () => {
    expect(
      configAddresses("qemu", {
        ipconfig1: "ip=10.0.1.5/24",
        ipconfig0: "ip=10.0.0.5/24,gw=10.0.0.1",
      })
    ).toEqual(["10.0.0.5", "10.0.1.5"]);
  });

  it("drops duplicates and malformed addresses", () => {
    expect(
      configAddresses("qemu", {
        ipconfig0: "ip=10.0.0.5/24",
        ipconfig1: "ip=10.0.0.5/24",
        ipconfig2: "ip=999.0.0.1/24",
      })
    ).toEqual(["10.0.0.5"]);
  });
});

describe("nameGuess", () => {
  const api = "https://10.1.2.3:8006";

  it.each([
    ["Ubuntu-DB-112", "10.1.2.112"],
    ["Ubuntu-2204", null],
    ["Win10-250-old", "10.1.2.250"],
    ["pve-host", null],
    ["vm-0", null],
    ["vm-255", null],
    ["vm-254", "10.1.2.254"],
    ["vm-007", "10.1.2.7"],
  ])("%s -> %s", (name, expected) => {
    expect(nameGuess(name, api)).toBe(expected);
  });

  it("returns null when the API host is not an IPv4 literal", () => {
    expect(nameGuess("db-112", "https://pve.example.test:8006")).toBeNull();
    expect(nameGuess("db-112", "not a url")).toBeNull();
  });
});

describe("addressCandidates", () => {
  const api = "https://10.1.2.3:8006";

  it("lists config addresses first, then the name guess", () => {
    expect(
      addressCandidates(
        { name: "db-112", type: "qemu" },
        { ipconfig0: "ip=10.1.2.50/24" },
        api
      )
    ).toEqual([
      { address: "10.1.2.50", source: "config" },
      { address: "10.1.2.112", source: "name" },
    ]);
  });

  it("does not repeat a guess already present in config", () => {
    expect(
      addressCandidates(
        { name: "db-112", type: "qemu" },
        { ipconfig0: "ip=10.1.2.112/24" },
        api
      )
    ).toEqual([{ address: "10.1.2.112", source: "config" }]);
  });

  it("falls back to the name guess without a config", () => {
    expect(
      addressCandidates({ name: "db-112", type: "lxc" }, null, api)
    ).toEqual([{ address: "10.1.2.112", source: "name" }]);
  });
});
