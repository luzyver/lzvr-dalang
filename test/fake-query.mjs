// Exercise the real CLI launch options and MCP endpoint without contacting an AI provider.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const args = process.argv.slice(2);
const claude = args.includes('--output-format');
const token = process.env.LZVR_MCP_TOKEN;
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
if (!token || args.join(' ').includes(token) || prompt.includes(token)) process.exit(1);
let url;
if (claude) {
  if (!args.includes('--disable-slash-commands') || !args.includes('--strict-mcp-config') || !args.includes('--tools') || args[args.indexOf('--tools') + 1] !== '') process.exit(1);
  const { mcpServers } = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
  if (Object.keys(mcpServers).join() !== 'dalang' || mcpServers.dalang.headers.Authorization !== 'Bearer ${LZVR_MCP_TOKEN}') process.exit(1);
  url = mcpServers.dalang.url;
} else {
  if (!['--ignore-user-config', 'shell_tool', 'unified_exec', 'features.multi_agent=false', 'features.view_image=false', 'mcp_servers.dalang.bearer_token_env_var="LZVR_MCP_TOKEN"'].every(a => args.includes(a))) process.exit(1);
  url = JSON.parse(args.find(a => a.startsWith('mcp_servers.dalang.url=')).split('=')[1]);
}
const client = new Client({ name: 'fixture', version: '1' });
await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: 'Bearer ' + token } } }));
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  if (r.isError) throw new Error('tool failed');
  return JSON.parse(r.content[0].text);
};
const [db] = await call('db_list_connections');
const connection = db.id;
const schema = await call('db_schema', { connection, table: 'notaris' });
const table = schema.schemas[0].tables[0].name;
const { results } = await call('db_query', { connection, sql: "SELECT COUNT(DISTINCT id) AS n FROM " + table + " WHERE status = 'active';" });
await client.close();
const text = connection + ' ' + results[0].rows[0][0];
console.log(JSON.stringify(claude ? { type: 'assistant', message: { content: [{ type: 'text', text }] } }
  : { type: 'item.completed', item: { type: 'agent_message', text } }));
console.log(JSON.stringify(claude ? { type: 'result', is_error: false } : { type: 'turn.completed' }));
