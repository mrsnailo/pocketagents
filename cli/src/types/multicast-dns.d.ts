// Minimal types for multicast-dns 7 (the package ships none).
declare module 'multicast-dns' {
  interface Mdns {
    on(event: 'response' | 'query', listener: (packet: any) => void): this;
    on(event: 'error' | 'warning', listener: (error: Error) => void): this;
    query(query: { questions: Array<{ name: string; type: string }> }): void;
    destroy(): void;
  }
  function makeMdns(options?: Record<string, unknown>): Mdns;
  export default makeMdns;
}
