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

/**
 * Gateway withdraw, done in the app instead of with `GatewayClient.withdraw()`.
 *
 * Why: @circle-fin/x402-batching (3.5.0 up to at least 4.0.1) has the old Arc
 * Testnet RPC, https://rpc.testnet.arc.network, built into CHAIN_CONFIGS. That
 * host no longer exists. `new GatewayClient({ rpcUrl })` fixes the client's own
 * reads, but `withdraw()` always sends the destination `gatewayMint` through
 * CHAIN_CONFIGS[chain].rpcUrl. Delete this file and go back to
 * `gateway.withdraw()` once the library uses the new host or honours `rpcUrl`.
 *
 * Everything the library exports is reused. The burn intent typed data, the
 * minter ABI and the Gateway API URL are not exported, so they are copied from
 * its `withdraw()`.
 */

import {
  CHAIN_CONFIGS,
  type GatewayClient,
  type SupportedChainName,
  type WithdrawResult,
} from "@circle-fin/x402-batching/client";
import {
  createPublicClient,
  createWalletClient,
  http,
  maxUint256,
  pad,
  parseUnits,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";

export const ARC_TESTNET_RPC = "https://rpc.testnet.arc.io";

/** The RPC to use for a chain: the live Arc Testnet host, else the library's default. */
export function rpcUrlFor(chain: SupportedChainName): string | undefined {
  return chain === "arcTestnet" ? ARC_TESTNET_RPC : CHAIN_CONFIGS[chain].rpcUrl;
}

const GATEWAY_API = "https://gateway-api-testnet.circle.com/v1";
const MAX_FEE = "2.01"; // USDC, the library's default

const BURN_INTENT_TYPES = {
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
} as const;

const GATEWAY_MINTER_ABI = [
  {
    name: "gatewayMint",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "attestationPayload", type: "bytes" },
      { name: "signature", type: "bytes" },
    ],
    outputs: [],
  },
] as const;

const toBytes32 = (address: Address) =>
  pad(address.toLowerCase() as Hex, { size: 32 });

/** Same as `gateway.withdraw(amount, options)`, but mints through `rpcUrlFor(chain)`. */
export async function withdraw(
  gateway: GatewayClient,
  amount: string,
  options: { chain: SupportedChainName; recipient?: Address },
): Promise<WithdrawResult> {
  const source = gateway.chainConfig;
  const destination = CHAIN_CONFIGS[options.chain];
  const value = parseUnits(amount, 6);
  const recipient = options.recipient ?? gateway.address;

  const { gateway: balance } = await gateway.getBalances();
  if (balance.available < value) {
    throw new Error(
      `Insufficient available balance. Have: ${balance.formattedAvailable}, Need: ${amount}`,
    );
  }

  const burnIntent = {
    maxBlockHeight: maxUint256,
    maxFee: parseUnits(MAX_FEE, 6),
    spec: {
      version: 1,
      sourceDomain: source.domain,
      destinationDomain: destination.domain,
      sourceContract: toBytes32(source.gatewayWallet),
      destinationContract: toBytes32(destination.gatewayMinter),
      sourceToken: toBytes32(source.usdc),
      destinationToken: toBytes32(destination.usdc),
      sourceDepositor: toBytes32(gateway.address),
      destinationRecipient: toBytes32(recipient),
      sourceSigner: toBytes32(gateway.address),
      destinationCaller: toBytes32(zeroAddress),
      value,
      salt: toHex(crypto.getRandomValues(new Uint8Array(32))),
      hookData: "0x",
    },
  } as const;

  const signature = await gateway.account.signTypedData({
    domain: { name: "GatewayWallet", version: "1" },
    types: BURN_INTENT_TYPES,
    primaryType: "BurnIntent",
    message: burnIntent,
  });

  const response = await fetch(`${GATEWAY_API}/transfer`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify([{ burnIntent, signature }], (_, v) =>
      typeof v === "bigint" ? v.toString() : v,
    ),
  });
  const result = await response.json();
  if (
    result.success === false ||
    result.error ||
    !result.attestation ||
    !result.signature
  ) {
    throw new Error(
      `Gateway API error: ${result.message || result.error || JSON.stringify(result)}`,
    );
  }

  const transport = http(rpcUrlFor(options.chain));
  const walletClient = createWalletClient({
    account: gateway.account,
    chain: destination.chain,
    transport,
  });
  const publicClient = createPublicClient({ chain: destination.chain, transport });

  const mintTxHash = await walletClient.writeContract({
    address: destination.gatewayMinter,
    abi: GATEWAY_MINTER_ABI,
    functionName: "gatewayMint",
    args: [result.attestation, result.signature],
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: mintTxHash });
  if (receipt.status !== "success") {
    throw new Error(`Mint transaction failed: ${mintTxHash}`);
  }

  return {
    mintTxHash,
    amount: value,
    formattedAmount: amount,
    sourceChain: source.chain.name,
    destinationChain: destination.chain.name,
    recipient,
  };
}
