/** The asset a dco.* alert is about (rawEvent.assetId); other event types never link to a host. */
export function alertAssetId(type: string, rawEvent: unknown): string | null {
  const id = (rawEvent as { assetId?: unknown } | null)?.assetId
  return type.startsWith('dco.') && typeof id === 'string' ? id : null
}
