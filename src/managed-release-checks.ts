import { createHash } from 'node:crypto';

type Attempt = {
  run: string;
  attempt: string;
  hash: string;
};

type Binding = Attempt & { session_id: string };

export function originalSession(saved: Binding, request: Attempt, expected?: string): string {
  if (saved.run !== request.run || saved.attempt !== request.attempt || saved.hash !== request.hash
      || !saved.session_id || (expected && expected !== saved.session_id)) {
    throw new Error('Attempt conflict');
  }
  return saved.session_id;
}

export function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

// Hash the original result text, including whitespace, in the existing wire order.
export function resultReceipt({ run, attempt, hash, session_id }: Binding, data: string): string {
  return digest(JSON.stringify([run, attempt, hash, session_id, digest(data)]));
}

export function matchesSeal(saved: string | undefined, receipt: string): boolean {
  if (saved === undefined) return false;
  if (saved !== receipt) throw new Error('Receipt conflict');
  return true;
}

export function releaseEvidence(receipt: string): string {
  return 'sha256:' + receipt;
}

export function checkRelease(requested: string | undefined, receipt: string): void {
  if (requested !== releaseEvidence(receipt)) throw new Error('Release conflict');
}

// An existing claim is final for cleanup even if publication was interrupted.
export function priorRelease(saved: string | undefined, receipt: string): 'released' | 'quarantined' | undefined {
  if (!saved) return undefined;
  const prior = JSON.parse(saved);
  if (prior.receipt !== receipt || (prior.status !== 'released' && prior.status !== 'quarantined')) {
    throw new Error('Release conflict');
  }
  return prior.status;
}
