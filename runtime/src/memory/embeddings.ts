export interface EmbeddingProvider {
  embed(text: string): Promise<number[]>;
  embedBatch(texts: string[]): Promise<number[][]>;
}

/** Cosine similarity in [-1, 1]. Throws on dimension mismatch. */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) throw new Error('EMBEDDING_DIM_MISMATCH');
  if (a.length === 0) return 0;
  let dot = 0;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    ma += a[i] * a[i];
    mb += b[i] * b[i];
  }
  const denom = Math.sqrt(ma) * Math.sqrt(mb);
  if (denom === 0) return 0;
  return dot / denom;
}

/**
 * Deterministic in-memory embedding provider for tests and offline use.
 * Bag-of-words hash vectors L2-normalized to unit length, so notes sharing
 * tokens produce higher cosine similarity. Output is stable across calls.
 */
export class MockEmbeddingProvider implements EmbeddingProvider {
  private readonly dim: number;
  private readonly cache = new Map<string, number[]>();

  constructor(dim = 16) {
    this.dim = dim;
  }

  async embed(text: string): Promise<number[]> {
    const cached = this.cache.get(text);
    if (cached) return cached;
    const vec = new Array(this.dim).fill(0);
    const tokens = text.toLowerCase().split(/\s+/).filter(Boolean);
    for (const token of tokens) {
      let h = 0;
      for (let i = 0; i < token.length; i++) {
        h = (h * 31 + token.charCodeAt(i)) | 0;
      }
      vec[Math.abs(h) % this.dim] += 1;
    }
    let mag = 0;
    for (let i = 0; i < this.dim; i++) mag += vec[i] * vec[i];
    mag = Math.sqrt(mag) || 1;
    for (let i = 0; i < this.dim; i++) vec[i] = vec[i] / mag;
    this.cache.set(text, vec);
    return vec;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    return Promise.all(texts.map((t) => this.embed(t)));
  }
}
