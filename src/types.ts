export interface Certificate {
  id: string;
  cfCertificateId?: string | null;
  issuedTo: string;
  commonName: string;
  validityDays: number;
  certificatePem: string;
  status: 'pending' | 'active' | 'revoked';
  expiresOn: string;
  fingerprintSha256: string;
  serialNumber: string;
  createdAt: string;
}
