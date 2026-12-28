import { and, eq, sql } from 'drizzle-orm'
import { verifyMessage, type Address, type Hex } from 'viem'
import { db } from '@/lib/db'
import { participationEvents, participationProfiles } from '@/lib/db/schema'

export const BASE_CHAIN_ID = 8453
export const SIGNATURE_WINDOW_MS = 2 * 60 * 1000

const ADDRESS = /^0x[a-fA-F0-9]{40}$/
const SIGNATURE = /^0x[a-fA-F0-9]{130,}$/

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

export class ApiError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

export function walletActionMessage(
  action: string,
  walletAddress: string,
  timestamp: number,
  payload: unknown = null,
) {
  return [
    'CloudMiner wallet authorization',
    `Action: ${action}`,
    `Wallet: ${walletAddress.toLowerCase()}`,
    `Chain ID: ${BASE_CHAIN_ID}`,
    `Timestamp: ${timestamp}`,
    `Payload: ${JSON.stringify(payload)}`,
    'This authorization can be used once.',
  ].join('\n')
}

export function normalizeWallet(value: unknown) {
  const address = typeof value === 'string' ? value.toLowerCase() : ''
  if (!ADDRESS.test(address)) throw new ApiError('Invalid wallet address', 400)
  return address
}

export async function verifyWalletAction({
  walletAddress,
  action,
  timestamp,
  signature,
  payload,
}: {
  walletAddress: string
  action: string
  timestamp: unknown
  signature: unknown
  payload?: unknown
}) {
  const issuedAt = Number(timestamp)
  if (!Number.isSafeInteger(issuedAt) || Math.abs(Date.now() - issuedAt) > SIGNATURE_WINDOW_MS) {
    throw new ApiError('Signature request expired. Please try again.', 401)
  }
  if (typeof signature !== 'string' || !SIGNATURE.test(signature)) {
    throw new ApiError('Wallet signature required', 401)
  }
  const valid = await verifyMessage({
    address: walletAddress as Address,
    message: walletActionMessage(action, walletAddress, issuedAt, payload),
    signature: signature as Hex,
  }).catch(() => false)
  if (!valid) throw new ApiError('Wallet signature is invalid', 401)
}

/** Persist the signed timestamp as a one-time authorization while serializing requests per wallet. */
export async function consumeWalletAuthorization(
  tx: Transaction,
  walletAddress: string,
  action: string,
  timestamp: unknown,
) {
  const issuedAt = Number(timestamp)
  const now = new Date()
  await tx
    .insert(participationProfiles)
    .values({ walletAddress, chainId: BASE_CHAIN_ID, lastSeenAt: now, updatedAt: now })
    .onConflictDoUpdate({ target: participationProfiles.walletAddress, set: { lastSeenAt: now, updatedAt: now } })
  await tx
    .select({ walletAddress: participationProfiles.walletAddress })
    .from(participationProfiles)
    .where(eq(participationProfiles.walletAddress, walletAddress))
    .for('update')

  const [used] = await tx
    .select({ id: participationEvents.id })
    .from(participationEvents)
    .where(and(
      eq(participationEvents.walletAddress, walletAddress),
      eq(participationEvents.eventType, 'wallet_authorization'),
      sql`${participationEvents.metadata}->>'timestamp' = ${String(issuedAt)}`,
    ))
    .limit(1)
  if (used) throw new ApiError('This wallet authorization has already been used.', 409)

  await tx.insert(participationEvents).values({
    walletAddress,
    chainId: BASE_CHAIN_ID,
    eventType: 'wallet_authorization',
    metadata: { action, timestamp: String(issuedAt) },
  })
}
