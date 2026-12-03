/** Node-side checking for the pinned Deno npm import; runtime uses the package's own implementation. */
declare module "npm:postgres@3.4.8" {
  interface Transaction { unsafe(query: string, parameters?: unknown[]): Promise<Record<string, unknown>[]> }
  interface Client { begin<T>(callback: (transaction: Transaction) => Promise<T>): Promise<T> }
  export default function postgres(url: string, options: {
    max: number; prepare: boolean; connect_timeout: number; idle_timeout: number; max_lifetime: number;
    onnotice: () => void; connection: Record<string, string>;
  }): Client;
}
