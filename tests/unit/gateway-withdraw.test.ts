/**
 * Copyright 2026 Circle Internet Group, Inc.  All rights reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { recoverTypedDataAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  CHAIN_CONFIGS,
  type GatewayClient,
} from "@circle-fin/x402-batching/client";

const writeContract = vi.hoisted(() => vi.fn());
const waitForTransactionReceipt = vi.hoisted(() => vi.fn());
const http = vi.hoisted(() => vi.fn((url?: string) => ({ url })));
vi.mock("viem", async (importOriginal) => ({
  ...(await importOriginal<typeof import("viem")>()),
  http,
  createWalletClient: () => ({ writeContract }),
  createPublicClient: () => ({ waitForTransactionReceipt }),
}));

import { ARC_TESTNET_RPC, rpcUrlFor, withdraw } from "@/lib/gateway-withdraw";

const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
const DEST = "0x000000000000000000000000000000000000dEaD";

const gateway = {
  chainConfig: CHAIN_CONFIGS.arcTestnet,
  account,
  address: account.address,
  getBalances: vi.fn(),
} as unknown as GatewayClient;

const gatewayApi = (body: unknown) =>
  vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => body })));

beforeEach(() => {
  vi.mocked(gateway.getBalances).mockResolvedValue({
    gateway: { available: BigInt(5_000_000), formattedAvailable: "5" },
  } as Awaited<ReturnType<GatewayClient["getBalances"]>>);
  gatewayApi({ attestation: "0xa77e", signature: "0x5196" });
  writeContract.mockResolvedValue("0xm1n7");
  waitForTransactionReceipt.mockResolvedValue({ status: "success" });
});

describe("rpcUrlFor", () => {
  it("uses the live Arc Testnet host, not the library's dead one", () => {
    expect(rpcUrlFor("arcTestnet")).toBe(ARC_TESTNET_RPC);
    expect(CHAIN_CONFIGS.arcTestnet.rpcUrl).not.toBe(ARC_TESTNET_RPC);
  });

  it("keeps the library's default for other chains", () => {
    expect(rpcUrlFor("baseSepolia")).toBe(CHAIN_CONFIGS.baseSepolia.rpcUrl);
  });
});

describe("withdraw", () => {
  it("sends a burn intent signed by the seller, then mints through the live Arc RPC", async () => {
    const result = await withdraw(gateway, "1.5", { chain: "arcTestnet", recipient: DEST });

    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://gateway-api-testnet.circle.com/v1/transfer");
    const [{ burnIntent, signature }] = JSON.parse(init.body as string);
    expect(burnIntent.spec).toMatchObject({
      sourceDomain: CHAIN_CONFIGS.arcTestnet.domain,
      destinationDomain: CHAIN_CONFIGS.arcTestnet.domain,
      value: "1500000",
      destinationRecipient: `0x${DEST.slice(2).toLowerCase().padStart(64, "0")}`,
    });
    const signer = await recoverTypedDataAddress({
      domain: { name: "GatewayWallet", version: "1" },
      types: {
        TransferSpec: [
          { name: "version", type: "uint32" },
          { name: "sourceDomain", type: "uint32" },
          { name: "destinationDomain", type: "uint32" },
          { name: "sourceContract", type: "bytes32" },
          { name: "destinationContract", type: "bytes32" },
          { name: "sourceToken", type: "bytes32" },
          { name: "destinationToken", type: "bytes32" },
          { name: "sourceDepositor", type: "bytes32" },
          { name: "destinationRecipient", type: "bytes32" },
          { name: "sourceSigner", type: "bytes32" },
          { name: "destinationCaller", type: "bytes32" },
          { name: "value", type: "uint256" },
          { name: "salt", type: "bytes32" },
          { name: "hookData", type: "bytes" },
        ],
        BurnIntent: [
          { name: "maxBlockHeight", type: "uint256" },
          { name: "maxFee", type: "uint256" },
          { name: "spec", type: "TransferSpec" },
        ],
      },
      primaryType: "BurnIntent",
      message: burnIntent,
      signature,
    });
    expect(signer).toBe(account.address);

    expect(http).toHaveBeenCalledWith(ARC_TESTNET_RPC);
    expect(writeContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: CHAIN_CONFIGS.arcTestnet.gatewayMinter,
        functionName: "gatewayMint",
        args: ["0xa77e", "0x5196"],
      }),
    );
    expect(result).toMatchObject({
      mintTxHash: "0xm1n7",
      amount: BigInt(1_500_000),
      formattedAmount: "1.5",
      recipient: DEST,
    });
  });

  it("defaults the recipient to the seller", async () => {
    const result = await withdraw(gateway, "1", { chain: "arcTestnet" });
    expect(result.recipient).toBe(account.address);
  });

  it("refuses more than the available balance before signing anything", async () => {
    await expect(withdraw(gateway, "5.000001", { chain: "arcTestnet" })).rejects.toThrow(
      /Insufficient available balance/,
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(writeContract).not.toHaveBeenCalled();
  });

  it("does not mint when the Gateway API refuses the transfer", async () => {
    gatewayApi({ success: false, message: "nope" });
    await expect(withdraw(gateway, "1", { chain: "arcTestnet" })).rejects.toThrow(
      "Gateway API error: nope",
    );
    expect(writeContract).not.toHaveBeenCalled();
  });

  it("fails when the mint transaction reverts", async () => {
    waitForTransactionReceipt.mockResolvedValue({ status: "reverted" });
    await expect(withdraw(gateway, "1", { chain: "arcTestnet" })).rejects.toThrow(
      "Mint transaction failed: 0xm1n7",
    );
  });
});
