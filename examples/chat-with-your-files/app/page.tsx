"use client";

import { useChat } from "@ai-sdk/react";
import { type FormEvent, useEffect, useState } from "react";

type Source = { id: string; title: string; version?: string };

export default function Page() {
  const { messages, sendMessage, status } = useChat();
  const [input, setInput] = useState("");
  const [files, setFiles] = useState<{ path: string }[]>([]);

  const refresh = () =>
    fetch("/api/files")
      .then((response) => response.json())
      .then((body: { files: { path: string }[] }) => setFiles(body.files));
  useEffect(() => {
    void refresh();
  }, []);

  const ask = (event: FormEvent) => {
    event.preventDefault();
    if (input.trim() === "") return;
    void sendMessage({ text: input });
    setInput("");
  };

  const upload = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    await fetch("/api/files", { method: "POST", body: new FormData(event.currentTarget) });
    event.currentTarget.reset();
    await refresh();
  };

  return (
    <main style={{ maxWidth: 760, margin: "0 auto", padding: "24px 16px" }}>
      <h1 style={{ fontSize: 22 }}>Chat with your files</h1>
      <p style={{ color: "#555" }}>
        Answers come from the files below, with a citation for every source (file path and version).
      </p>

      <section style={{ border: "1px dashed #bbb", padding: 12, marginBottom: 16 }}>
        <strong>Files</strong>
        <ul style={{ margin: "8px 0" }}>
          {files.map((file) => (
            <li key={file.path}>
              <code>{file.path}</code>
            </li>
          ))}
        </ul>
        <form onSubmit={upload}>
          <input type="file" name="file" accept=".md,.txt,.pdf,.docx,.html" /> <button type="submit">Add file</button>
        </form>
      </section>

      {messages.map((message) => {
        const text = message.parts.map((part) => (part.type === "text" ? part.text : "")).join("");
        // The draft streams as reasoning (`draft: "reasoning"`); the answer replaces it when it is final.
        const draft = message.parts.map((part) => (part.type === "reasoning" ? part.text : "")).join("");
        const sources: Source[] = message.parts.flatMap((part) => {
          if (part.type !== "source-document" && part.type !== "source-url") return [];
          const meta = part.providerMetadata?.mirabase as { version_id?: string } | undefined;
          return [{ id: part.sourceId, title: part.title ?? part.sourceId, version: meta?.version_id }];
        });
        return (
          <div key={message.id} style={{ margin: "12px 0" }}>
            <div style={{ fontWeight: 600 }}>{message.role === "user" ? "You" : "Mirabase"}</div>
            <div style={{ whiteSpace: "pre-wrap", color: text === "" ? "#888" : undefined }}>{text === "" ? draft : text}</div>
            {sources.length > 0 && (
              <ol style={{ fontSize: 13, color: "#555" }}>
                {sources.map((source) => (
                  <li key={source.id}>
                    [{source.id}] <code>{source.title}</code>
                    {source.version ? ` @ ${source.version}` : ""}
                  </li>
                ))}
              </ol>
            )}
          </div>
        );
      })}

      <form onSubmit={ask} style={{ display: "flex", gap: 8, marginTop: 16 }}>
        <input
          value={input}
          onChange={(event) => setInput(event.target.value)}
          placeholder="Ask about your files, e.g. When do we ship?"
          style={{ flex: 1, padding: 8 }}
        />
        <button type="submit" disabled={status === "submitted" || status === "streaming"}>
          Ask
        </button>
      </form>
    </main>
  );
}
