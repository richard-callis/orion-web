/**
 * Every column that holds a value encrypted with ORION_ENCRYPTION_KEY. The key rotation route
 * re-encrypts exactly these; encrypted-fields.test.ts fails on a new one that is not listed
 * (its header says what it cannot see).
 */
export type EncryptedField = {
  model: string // also the table name (none of these is @@map-ped)
  id: string
  field: string
  format: 'text' | 'jsonString' // jsonString: the enc:v1: value is a JSON string in a Json column
  // A value without enc:v1: is plain text to encrypt, to leave alone, or damage to report.
  plaintext: 'encrypt' | 'skip' | 'report'
}

const text = (model: string, field: string, plaintext: EncryptedField['plaintext'] = 'skip', id = 'id'): EncryptedField =>
  ({ model, id, field, format: 'text', plaintext })

// Rotation order: the large tables first, so row locks on the small, busy ones are held only briefly.
export const ENCRYPTED_FIELDS: readonly EncryptedField[] = [
  text('FactoryTranscript', 'wrappedKey', 'report'), // only the wrapping: the data key and object stay
  text('FactoryBuildLog', 'wrappedKey', 'report', 'buildId'),
  text('Environment', 'gatewayToken', 'encrypt'),
  text('Environment', 'kubeconfig', 'encrypt'),
  text('Environment', 'federationToken', 'encrypt'),
  text('ExternalModel', 'apiKey', 'encrypt'),
  text('WebhookTrigger', 'secret'),
  text('User', 'totpSecretEncrypted'),
  text('User', 'totpRecoveryCodesEncrypted'),
  text('User', 'githubTokenEncrypted'),
  text('Agent', 'mcpToken'),
  text('EnvironmentGitCredential', 'secret'),
  text('FactoryRepoKey', 'secret'),
  { model: 'SystemSetting', id: 'key', field: 'value', format: 'jsonString', plaintext: 'skip' },
]
