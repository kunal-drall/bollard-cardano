import { describe, expect, it } from "vitest";
import type { Deployment } from "./node.js";
import { deploymentSection, replaceSection } from "./report.js";

const h = (c: string) => c.repeat(64);
const d: Deployment = {
  network: "preprod",
  protocol: { seedUtxo: { txHash: h("1"), outputIndex: 0 }, authKeyHash: "ab".repeat(28), applyDelay: 0 },
  facilityRef: { txHash: h("2"), outputIndex: 0 },
  scripts: { protocolPolicy: "cd".repeat(28), facilityHash: "ef".repeat(28), facilityAddress: "addr_test1wfacility" },
  testToken: { policyId: "12".repeat(28), name: "74555344", ticker: "tUSD" },
  txs: { protocolLaunch: h("3"), facilityScript: h("2"), testTokenMint: h("4") },
};

describe("README deployment section", () => {
  it("lists every deployed item with explorer links", () => {
    const s = deploymentSection(d, null);
    expect(s).toMatch(/^## Deployment \(preprod\)/);
    expect(s).toContain("`" + "ef".repeat(28) + "`");
    expect(s).toContain("https://preprod.cardanoscan.io/address/addr_test1wfacility");
    expect(s).toContain(`https://preprod.cardanoscan.io/transaction/${h("3")}`);
    expect(s).toContain(`https://preprod.cardanoscan.io/tokenPolicy/${"12".repeat(28)}`);
    expect(s).not.toContain("Demo facilities");
  });

  it("tabulates the demo facilities with labelled transactions", () => {
    const s = deploymentSection(d, {
      network: "preprod",
      steps: {
        "fund demo wallets": { txs: { transfer: h("5") } },
        "active facility: open, fund, pay supplier, repay": { facility: h("a"), txs: { open: h("6"), fund: h("7") } },
      },
    });
    expect(s).toContain("### Demo facilities");
    expect(s).toContain(`[open](https://preprod.cardanoscan.io/transaction/${h("6")})`);
    expect(s).toContain("rejected by the covenant");
    expect(s).not.toContain(h("5"));
  });

  it("replaces only the deployment section", () => {
    const readme = "# T\n\n## Quick start\n\nx\n\n## Deployment (preprod)\n\nold\n\n## Tests\n\ny\n";
    const out = replaceSection(readme, "## Deployment (preprod)\n\nnew\n");
    expect(out).toBe("# T\n\n## Quick start\n\nx\n\n## Deployment (preprod)\n\nnew\n\n## Tests\n\ny\n");
    expect(() => replaceSection("# none\n", "x")).toThrow(/no '## Deployment/);
  });
});
