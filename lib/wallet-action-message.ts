export const BASE_CHAIN_ID = 8453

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
