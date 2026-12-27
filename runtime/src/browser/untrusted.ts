import { currentUntrustedNonce, labelUntrusted } from '../tools/untrusted.ts';

/** Page text for the model, labelled with the nonce of the gateway call in progress. */
export function wrapUntrusted(source: string, snapshotId: string, body: string): string {
  return labelUntrusted(body, `browser:${source}`, currentUntrustedNonce(), { snapshot: snapshotId });
}
