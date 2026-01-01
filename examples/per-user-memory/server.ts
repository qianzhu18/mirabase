// The same bot over HTTP, for trying it from curl or your own front end:
//
//   node server.ts                (pnpm serve)  -> http://127.0.0.1:3415
//   curl -s localhost:3415/chat -d '{"user":"alice","message":"I am vegetarian."}'
import { createServer } from "node:http";

import { chat } from "./bot.ts";

const port = Number(process.env.PORT ?? 3415);
createServer(async (request, response) => {
  if (request.method !== "POST" || request.url !== "/chat") {
    response.writeHead(404).end();
    return;
  }
  try {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { user, message } = JSON.parse(body) as { user?: string; message?: string };
    if (!user || !/^[\w-]{1,64}$/u.test(user) || !message) {
      response.writeHead(400, { "content-type": "application/json" }).end('{"error":"user and message are required"}');
      return;
    }
    const reply = await chat(user, message);
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ reply }));
  } catch (error) {
    response.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: String(error) }));
  }
}).listen(port, "127.0.0.1", () => console.log(`per-user memory bot on http://127.0.0.1:${port}/chat`));
