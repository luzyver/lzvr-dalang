import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export const issuer = 'https://workspace.val.id';
export const resource = issuer + '/mcp';

export class WorkspaceUnauthorized extends Error {}

/** Keep credentials on the fixed origin and check the connection before every request. */
export async function withWorkspaceClient<T>(token: string, active: () => boolean, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'dalang', version: '1' });
  let unauthorized = false;
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    requestInit: { headers: { authorization: 'Bearer ' + token } },
    fetch: async (input, init) => {
      const cleanup = init?.method === 'DELETE';
      if (!cleanup && !active()) throw Error('Connection changed');
      const timeout = AbortSignal.timeout(cleanup ? 3000 : 30_000);
      const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      const response = await fetch(input, { ...init, redirect: 'error', signal });
      if (init?.method === 'POST' && response.status === 401) unauthorized = true;
      return response;
    },
  });
  try {
    await client.connect(transport);
    if (!active()) throw Error('Access revoked');
    const result = await run(client);
    if (!active()) throw Error('Access revoked');
    return result;
  } catch (error) {
    if (unauthorized) throw new WorkspaceUnauthorized();
    throw error;
  } finally {
    await transport.terminateSession().catch(() => {});
    await client.close().catch(() => {});
  }
}
