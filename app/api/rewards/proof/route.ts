import { and, eq, sql } from 'drizzle-orm'
import { NextResponse } from 'next/server'
import { privateKeyToAccount } from 'viem/accounts'
import { isAddress, parseUnits, type Address, type Hex } from 'viem'
import { db } from '@/lib/db'
import { participationEvents, participationProfiles } from '@/lib/db/schema'

const BASE_CHAIN_ID = 8453
const MAX_CLAIM_SHM = 1000
const MIN_CLAIM_SHM = 0.000001
const SHM_DECIMALS = 18
const PROOF_COOLDOWN_MS = 60 * 60 * 1000

function getSigner() {
  const key = process.env.SHM_REWARD_SIGNER_PRIVATE_KEY
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) return null
  return privateKeyToAccount(key as Hex)
}

async function reserveProofIssue(walletAddress: string) {
  const nowMs = Date.now()
  await db.transaction(async (tx) => {
    const now = new Date(nowMs)
    await tx
      .insert(participationProfiles)
      .values({ walletAddress, chainId: BASE_CHAIN_ID, lastSeenAt: now, updatedAt: now })
      .onConflictDoUpdate({ target: participationProfiles.walletAddress, set: { lastSeenAt: now, updatedAt: now } })
    await tx
      .select({ walletAddress: participationProfiles.walletAddress })
      .from(participationProfiles)
      .where(eq(participationProfiles.walletAddress, walletAddress))
      .for('update')

    const [recentProof] = await tx
      .select({ id: participationEvents.id })
      .from(participationEvents)
      .where(and(
        eq(participationEvents.walletAddress, walletAddress),
        eq(participationEvents.eventType, 'reward_proof_issued'),
        sql`CAST(${participationEvents.metadata}->>'issuedAt' AS BIGINT) > ${nowMs - PROOF_COOLDOWN_MS}`,
      ))
      .limit(1)
    if (recentProof) throw new Error('A reward proof was already issued recently.')

    await tx.insert(participationEvents).values({
      walletAddress,
      chainId: BASE_CHAIN_ID,
      eventType: 'reward_proof_issued',
      metadata: { issuedAt: String(nowMs) },
    })
  })
}

export async function POST(request: Request) {
  try {
    const payload = await request.json() as { walletAddress?: string; amount?: string; nonce?: number; expiresAt?: number; chainId?: number }
    const walletAddress = payload.walletAddress
    const amount = payload.amount
    const expiresAt = payload.expiresAt

    if (!walletAddress || !isAddress(walletAddress) || payload.chainId !== BASE_CHAIN_ID) {
      return NextResponse.json({ error: 'A valid Base Mainnet wallet is required.' }, { status: 400 })
    }
    if (!amount || !/^\d+(\.\d{1,6})?$/.test(amount) || Number(amount) < MIN_CLAIM_SHM || Number(amount) > MAX_CLAIM_SHM) {
      return NextResponse.json({ error: 'Reward amount is outside the allowed range.' }, { status: 400 })
    }
    if (expiresAt === undefined || !Number.isSafeInteger(expiresAt) || expiresAt <= Math.floor(Date.now() / 1000) || expiresAt > Math.floor(Date.now() / 1000) + 900) {
      return NextResponse.json({ error: 'Invalid or expired reward proof parameters.' }, { status: 400 })
    }

    if (process.env.SHM_REWARDS_LIVE !== 'true') {
      return NextResponse.json({ error: 'Reward proofs are disabled until production verification is complete.' }, { status: 503, headers: { 'cache-control': 'no-store' } })
    }

    const signer = getSigner()
    const claimContract = process.env.NEXT_PUBLIC_SHM_CLAIM_CONTRACT
    if (!signer || !claimContract || !isAddress(claimContract)) {
      return NextResponse.json({ error: 'Reward proof service is not configured.' }, { status: 503 })
    }

    const normalizedWallet = walletAddress.toLowerCase()
    const serverNonce = BigInt(Date.now())
    const serverExpiresAt = Math.min(expiresAt, Math.floor(Date.now() / 1000) + 600)
    const amountWei = parseUnits(amount, SHM_DECIMALS)
    const signature = await signer.signTypedData({
      domain: { name: 'SHM Rewards', version: '1', chainId: BASE_CHAIN_ID, verifyingContract: claimContract as Address },
      types: { Reward: [{ name: 'account', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'expiresAt', type: 'uint256' }] },
      primaryType: 'Reward',
      message: { account: normalizedWallet as Address, amount: amountWei, nonce: serverNonce, expiresAt: BigInt(serverExpiresAt) },
    })
    await reserveProofIssue(normalizedWallet)

    return NextResponse.json({ amount, amountWei: amountWei.toString(), nonce: serverNonce.toString(), expiresAt: serverExpiresAt, signature, contract: claimContract }, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    if (error instanceof Error && error.message === 'A reward proof was already issued recently.') {
      return NextResponse.json({ error: error.message }, { status: 429, headers: { 'cache-control': 'no-store' } })
    }
    console.error('[rewards/proof] request failed', error)
    return NextResponse.json({ error: 'Unable to create reward proof.' }, { status: 500 })
  }
}
