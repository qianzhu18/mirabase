// TypeScript SDK quickstart. Build the SDK first: pnpm install && pnpm --filter @mirabase/sdk build
//   eval "$(scripts/dev/stack.sh env)" && node examples/quickstart.mjs
import { Mirabase } from "../sdk/dist/index.js";

const mb = new Mirabase({ baseUrl: process.env.MIRABASE_API_URL });
const path = "/notes/launch-ts.md";

const v1 = await mb.files.write(path, "The launch is on March 14.\nTina owns the checklist.\n", { contentType: "text/markdown" });
const file = await mb.files.read(path);
const v2 = await mb.files.edit(path, { old_text: "March 14", new_text: "March 21" }, { ifMatch: file.etag });
console.log("versions:", v1.version_id, "->", v2.version_id);

const reverted = await mb.files.revert(path, v1.version_id);
console.log("reverted to a new version:", reverted.latest_version_id);

const hits = await mb.search("who owns the checklist?");
console.log("top hit:", hits[0]?.path);
