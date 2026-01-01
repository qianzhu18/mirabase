import { mirabase } from "@/lib/mirabase";

// The list changes with every upload: never prerender it.
export const dynamic = "force-dynamic";

/** The files in this app's Space. */
export async function GET() {
  const mb = await mirabase();
  const files: { path: string; size?: number; modified_at?: string }[] = [];
  for await (const node of mb.tree("/", { recursive: true })) {
    if (node.kind !== "file") continue;
    files.push({ path: node.path, size: node.size_bytes, modified_at: node.modified_at });
  }
  return Response.json({ files });
}

/** Adds an uploaded file under /uploads. Every upload of the same name is a new version of that file. */
export async function POST(request: Request) {
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File) || file.name === "") return Response.json({ error: "no file" }, { status: 400 });
  const name = file.name.replace(/[^\w.-]+/gu, "-");
  const mb = await mirabase();
  const written = await mb.files.write(`/uploads/${name}`, file, {
    contentType: file.type || "application/octet-stream",
    waitSeconds: 5,
  });
  return Response.json({ path: `/uploads/${name}`, version_id: written.version_id });
}
