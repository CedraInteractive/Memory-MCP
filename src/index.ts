import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import { z } from "zod";
import {
  fold,
  toFtsQuery,
  looksLikeSecret,
  buildIndexMarkdown,
  resolveAuthor,
  type IndexRow,
} from "./lib";

interface Env {
  MEMORY_MCP: DurableObjectNamespace;
  DB: D1Database;
  AUTH_TOKEN?: string; // legacy single shared token (backward-compatible fallback)
  AUTH_TOKENS?: string; // {"<token>":"author"} JSON — verified identity
}

// The worker fetch turns a Bearer token into a verified author and carries it to the
// Durable Object via ctx.props (McpAgent reads it in _init(ctx.props)).
type Props = { author: string };

export class MemoryMCP extends McpAgent<Env, unknown, Props> {
  server = new McpServer({ name: "team-memory", version: "1.0.0" });

  private get db(): D1Database {
    return this.env.DB;
  }

  // The author comes from the token (props), never from the client — attribution can't be forged.
  private get author(): string {
    return this.props?.author ?? "unknown";
  }

  async init(): Promise<void> {
    // Full-text search — lightweight rows (no body). Diacritic/case-insensitive. Excludes deleted.
    this.server.registerTool(
      "memory_search",
      {
        description:
          "Full-text search across the team's shared memory (accent/case-insensitive). Returns lightweight rows (name, description, type, status, author); use memory_get for the full body.",
        inputSchema: { query: z.string(), limit: z.number().int().min(1).max(25).optional() },
      },
      async ({ query, limit }) => {
        const res = await this.db
          .prepare(
            `SELECT m.name, m.description, m.type, m.status, m.author, m.updated_at
             FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
             WHERE memories_fts MATCH ?1 AND m.deleted_at IS NULL
             ORDER BY rank LIMIT ?2`
          )
          .bind(toFtsQuery(query), limit ?? 8)
          .all();
        return { content: [{ type: "text", text: JSON.stringify(res.results ?? []) }] };
      }
    );

    // Fetch one memory's full body (lazy-body). Warns if it was deleted.
    this.server.registerTool(
      "memory_get",
      {
        description: "Fetch the full body of one memory by name.",
        inputSchema: { name: z.string() },
      },
      async ({ name }) => {
        const row = await this.db.prepare(`SELECT * FROM memories WHERE name = ?1`).bind(name).first();
        if (!row) return { content: [{ type: "text", text: `not found: ${name}` }] };
        if (row.deleted_at != null)
          return { content: [{ type: "text", text: `deleted: ${name} (use memory_restore)` }] };
        return { content: [{ type: "text", text: JSON.stringify(row) }] };
      }
    );

    // Write / update a note. author comes from the token. Previous version is archived. Secrets rejected.
    this.server.registerTool(
      "memory_upsert",
      {
        description:
          "Write/update a note in the team memory. One fact, short body. author is AUTOMATIC (from the token) — no parameter. DO NOT WRITE SECRETS — keys/tokens/passwords are rejected. The previous version is archived to history.",
        inputSchema: {
          name: z.string().regex(/^[a-z0-9-]+$/, "must be kebab-case"),
          description: z.string().min(1),
          body: z.string().min(1),
          type: z.enum(["feedback", "project", "reference", "shared"]).optional(),
          status: z.enum(["preferred", "tentative", "contested"]).optional(),
          project: z.string().optional(),
        },
      },
      async ({ name, description, body, type, status, project }) => {
        if (looksLikeSecret(body) || looksLikeSecret(description)) {
          return {
            content: [
              {
                type: "text",
                text: "REJECTED: content looks like a secret (key/token/password). Secrets are never written to team memory — keep them in local memory.",
              },
            ],
            isError: true,
          };
        }
        const author = this.author;
        const now = Date.now();
        const foldText = fold(`${name} ${description} ${body}`);
        const prev = await this.db.prepare(`SELECT * FROM memories WHERE name = ?1`).bind(name).first();
        const version = prev ? (prev.version as number) + 1 : 1;

        const stmts: D1PreparedStatement[] = [];
        if (prev) {
          // Archive the previous state (for restore + audit).
          stmts.push(
            this.db
              .prepare(
                `INSERT INTO memory_history
                 (name, version, description, type, status, body, author, project, changed_by, change_kind, archived_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,'upsert',?10)`
              )
              .bind(
                prev.name,
                prev.version,
                prev.description,
                prev.type,
                prev.status,
                prev.body,
                prev.author,
                prev.project ?? null,
                author,
                now
              )
          );
        }
        stmts.push(
          this.db
            .prepare(
              `INSERT INTO memories
               (name, description, type, status, body, author, project, fold, version, deleted_at, created_at, updated_at)
               VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,NULL,?10,?10)
               ON CONFLICT(name) DO UPDATE SET
                 description=?2, type=?3, status=?4, body=?5, author=?6, project=?7,
                 fold=?8, version=?9, deleted_at=NULL, updated_at=?10`
            )
            .bind(name, description, type ?? "shared", status ?? "preferred", body, author, project ?? null, foldText, version, now)
        );
        await this.db.batch(stmts);
        return {
          content: [{ type: "text", text: `saved: ${name} (v${version}, ${status ?? "preferred"}, @${author})` }],
        };
      }
    );

    // Soft-delete — reversible. The pre-delete state is archived to history.
    this.server.registerTool(
      "memory_delete",
      {
        description: "Delete a memory (SOFT — reversible via memory_restore). The deletion is archived to history.",
        inputSchema: { name: z.string() },
      },
      async ({ name }) => {
        const prev = await this.db
          .prepare(`SELECT * FROM memories WHERE name = ?1 AND deleted_at IS NULL`)
          .bind(name)
          .first();
        if (!prev) return { content: [{ type: "text", text: `not found or already deleted: ${name}` }] };
        const now = Date.now();
        await this.db.batch([
          this.db
            .prepare(
              `INSERT INTO memory_history
               (name, version, description, type, status, body, author, project, changed_by, change_kind, archived_at)
               VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,'delete',?10)`
            )
            .bind(
              prev.name,
              prev.version,
              prev.description,
              prev.type,
              prev.status,
              prev.body,
              prev.author,
              prev.project ?? null,
              this.author,
              now
            ),
          this.db.prepare(`UPDATE memories SET deleted_at = ?2, updated_at = ?2 WHERE name = ?1`).bind(name, now),
        ]);
        return { content: [{ type: "text", text: `deleted (soft): ${name} — restore with memory_restore` }] };
      }
    );

    // Restore a soft-deleted memory.
    this.server.registerTool(
      "memory_restore",
      {
        description: "Restore a soft-deleted memory by name.",
        inputSchema: { name: z.string() },
      },
      async ({ name }) => {
        const row = await this.db.prepare(`SELECT deleted_at FROM memories WHERE name = ?1`).bind(name).first();
        if (!row) return { content: [{ type: "text", text: `not found: ${name}` }] };
        if (row.deleted_at == null) return { content: [{ type: "text", text: `already active: ${name}` }] };
        await this.db
          .prepare(`UPDATE memories SET deleted_at = NULL, updated_at = ?2 WHERE name = ?1`)
          .bind(name, Date.now())
          .run();
        return { content: [{ type: "text", text: `restored: ${name}` }] };
      }
    );

    // A note's change history (version, who wrote/changed it, when). Body excluded — lightweight.
    this.server.registerTool(
      "memory_history",
      {
        description: "Get a memory's version history (who changed/deleted what, when).",
        inputSchema: { name: z.string(), limit: z.number().int().min(1).max(50).optional() },
      },
      async ({ name, limit }) => {
        const res = await this.db
          .prepare(
            `SELECT version, description, type, status, author, changed_by, change_kind, archived_at
             FROM memory_history WHERE name = ?1 ORDER BY version DESC LIMIT ?2`
          )
          .bind(name, limit ?? 10)
          .all();
        return { content: [{ type: "text", text: JSON.stringify(res.results ?? []) }] };
      }
    );

    // What changed since a timestamp — mid-session freshness (excludes deleted).
    this.server.registerTool(
      "memory_recent",
      {
        description:
          "Get recently updated memories (what changed in the team mid-session). Lightweight list, no body.",
        inputSchema: { since: z.number().optional(), limit: z.number().int().min(1).max(50).optional() },
      },
      async ({ since, limit }) => {
        const res = await this.db
          .prepare(
            `SELECT name, description, type, status, author, updated_at FROM memories
             WHERE updated_at > ?1 AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?2`
          )
          .bind(since ?? 0, limit ?? 20)
          .all();
        return { content: [{ type: "text", text: JSON.stringify(res.results ?? []) }] };
      }
    );
  }
}

// Lightweight index (plain REST) — a SessionStart hook can curl this. preferred first; budget-guarded.
async function memoryIndex(env: Env): Promise<string> {
  const res = await env.DB.prepare(
    `SELECT name, description, status, author FROM memories
     WHERE deleted_at IS NULL
     ORDER BY (status = 'preferred') DESC, updated_at DESC
     LIMIT 200`
  ).all();
  return buildIndexMarkdown((res.results ?? []) as unknown as IndexRow[]);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const bearer = (request.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const author = resolveAuthor(bearer || null, env.AUTH_TOKENS, env.AUTH_TOKEN);
    if (!author) return new Response("Unauthorized", { status: 401 });

    const url = new URL(request.url);
    if (url.pathname === "/index") {
      return new Response(await memoryIndex(env), {
        headers: { "content-type": "text/markdown; charset=utf-8" },
      });
    }
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      // Carry the verified author to the DO (McpAgent reads it via _init(ctx.props)).
      (ctx as unknown as { props: Props }).props = { author };
      return MemoryMCP.serve("/mcp", { binding: "MEMORY_MCP" }).fetch(request, env, ctx);
    }
    return new Response("Not found", { status: 404 });
  },
};
