import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import * as artifacts from "../../../../src/artifacts";
import { type Fixture, type Routes, hex } from "../fixture";
import { searchArtifactGitIn } from "../../../../src/artifacts/store/git";
import { context } from "../../../../src/artifacts/store/layout";
import { commit, publishRef } from "../../../../src/artifacts/store/refs";

export function routes(fx: Fixture): Routes {
  const { load, rootAgentId, once, dirs, instance } = fx;
  const { create, appendNative, publishFiles, script, submitDurable } =
    fx.agents;
  const { seedHistory } = fx.history;
  const { PNG_1X1 } = fx.media;
  return {
    "hide-git": async ({ hidden }) => {
      searchArtifactGitIn(
        hidden ? [await mkdtemp(join(tmpdir(), "browser-no-git-"))] : undefined,
      );
      return {};
    },
    "seed-markdown-reply": async ({ markdown, stream }) => {
      const agent = `markdown-reply-${hex(4)}`;
      await create(agent, "Markdown report");
      const finish = stream ? fx.agents.hold(agent) : undefined;
      script(
        agent,
        undefined,
        undefined,
        finish
          ? (event) => (event.type === "text_end" ? finish : undefined)
          : undefined,
      ).setResponses([fauxAssistantMessage(markdown)]);
      const item = await artifacts.create(dirs, {
        owner: agent,
        title: "Report",
      });
      const repo = String(item.repo_path);
      await Bun.write(join(repo, "index.md"), markdown);
      const store = context(dirs);
      const sha = await commit(store, repo, "Report predating Markdown limits");
      await publishRef(store, repo, sha!);
      return { agent, id: item.id };
    },
    "seed-named-artifacts": async (body) => {
      const { agent, titles } = body as {
        agent: string;
        titles: string[];
      };
      const ids: string[] = [];
      for (const title of titles) {
        const item = await artifacts.create(dirs, {
          owner: agent,
          title,
        });
        await Bun.write(
          join(String(item.repo_path), "index.md"),
          `# ${title}\n\n${title} body.\n`,
        );
        await artifacts.publish(dirs, agent, String(item.id));
        ids.push(String(item.id));
      }
      return { ids };
    },
    "seed-pane-reading": async (body) => {
      const item = await artifacts.create(dirs, {
        owner: rootAgentId(),
        title: "Reading document",
      });
      const content =
        typeof body?.markdown === "string"
          ? body.markdown
          : "# First document line\n\n" +
            Array.from(
              { length: 100 },
              (_, i) =>
                `## Section ${i + 1}\n\nDocument paragraph ${i + 1}.\n\n`,
            ).join("");
      await Bun.write(join(String(item.repo_path), "index.md"), content);
      const { version } = await artifacts.publish(
        dirs,
        rootAgentId(),
        String(item.id),
      );
      const conv = load(rootAgentId())!;
      await appendNative(
        conv,
        "Show the reading document.",
        `[Reading document](#artifact=${item.id})`,
      );
      const demo = "pane-reading-files";
      await once({ agent: demo }, () =>
        create(demo, "Reading files", rootAgentId()),
      );
      for (const draft of [1, 2, 3])
        await publishFiles(demo, {
          "reading.md": `${content}\nDraft ${draft}.\n`,
        });
      return { id: item.id, version, cwd: item.repo_path, demo };
    },
    "seed-doc-editor": async ({ markdown }) => {
      const agent = `editor-${hex(4)}`;
      await create(agent, "Survey notes");
      const item = await artifacts.create(dirs, {
        owner: agent,
        title: "Survey notes",
      });
      const repo = String(item.repo_path);
      await Bun.write(join(repo, "index.md"), markdown);
      await Bun.write(
        join(repo, "methods.md"),
        "# Methods\n\nTwo observers per station.\n",
      );
      const published = await artifacts.publish(dirs, agent, String(item.id));
      const revise = (find: string, replace: string) =>
        fauxAssistantMessage(
          [
            fauxToolCall("bash", {
              command: `cd ${JSON.stringify(repo)} && sed -i 's/${find}/${replace}/' index.md && git commit -am 'Revise observations'`,
            }),
          ],
          { stopReason: "toolUse" },
        );
      script(agent).setResponses([
        revise("Seven nests", "Eight nests"),
        fauxAssistantMessage("Updated the count."),
        revise("Eight nests", "Nine nests"),
        fauxAssistantMessage("Updated the count again."),
        revise("North shore", "West shore"),
        fauxAssistantMessage("Updated the shore."),
        revise("East shore", "South shore"),
        fauxAssistantMessage("Corrected the shore."),
        revise("Lake | 7", "Lake | 9"),
        fauxAssistantMessage("Updated the table."),
      ]);
      return { agent, id: item.id, repo, version: published.version };
    },
    "revise-doc": async ({ agent }) => {
      await submitDurable(
        agent,
        "Revise the survey observations in the Artifact and commit your changes.",
      );
      return {};
    },
    "seed-artifact-sections": async (body) => {
      const agent = `section-links-${hex(4)}`;
      await create(agent, "Artifact sections");
      const item = await artifacts.create(dirs, {
        owner: agent,
        title: "Section links",
      });
      await Bun.write(
        join(String(item.repo_path), "index.md"),
        body.markdown.replaceAll("$ARTIFACT", String(item.id)),
      );
      const { version } = await artifacts.publish(dirs, agent, String(item.id));
      script(agent).setResponses([
        fauxAssistantMessage(
          [
            body.replyMarkdown,
            `[Section](#artifact=${item.id}&section=browser-control-first-1) · [Missing section](#artifact=${item.id}&section=unknown)`,
          ]
            .filter(Boolean)
            .join("\n\n"),
        ),
      ]);
      await submitDurable(agent, "Show the second browser control section.");
      return { agent, id: item.id, version };
    },
    "seed-native-artifact-settings": async () => {
      const agent = `native-tools-${hex(4)}`;
      await create(agent, "Native tools");
      let id = "";
      script(agent).setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("artifact", {
              action: "create",
              title: "Native report",
            }),
            fauxToolCall("recurse_settings", { action: "themes" }),
          ],
          { stopReason: "toolUse" },
        ),
        async (request) => {
          const result = request.messages.findLast(
            (message) =>
              message.role === "toolResult" && message.toolName === "artifact",
          );
          const created = JSON.parse((result as any).content[0].text);
          id = created.id;
          const item = await artifacts.get(dirs, agent, id);
          await Bun.write(
            join(String(item.repo_path), "index.md"),
            "# Native report\n\nCreated by a direct tool call.\n",
          );
          await artifacts.publish(dirs, agent, id);
          return fauxAssistantMessage(`[Native report](#artifact=${id})`);
        },
      ]);
      await instance.durable.setSafetyReviewOff(agent, true);
      await submitDurable(
        agent,
        "Create a report Artifact and show the current themes.",
      );
      return { agent, id };
    },
    "add-slide-theme": async ({ agent, name, palette }) => {
      const path = join(instance.config.paths.CONFIG_DIR, "slide-palette");
      await Bun.write(path, palette);
      await fx.agents.sayDurable(
        agent,
        "Import this deck theme.",
        "Imported.",
        [
          fauxAssistantMessage(
            fauxToolCall("recurse_settings", {
              action: "add_theme",
              name,
              path,
            }),
            { stopReason: "toolUse" },
          ),
        ],
      );
      return {};
    },
    "seed-slide-deck": async () => {
      const agent = `slides-${hex(4)}`;
      await create(agent, "Wetlands survey");
      const item = await artifacts.create(dirs, {
        owner: agent,
        title: "Field notes",
      });
      const deck = {
        format: "recurse-slides/1",
        theme: "paper",
        slides: [
          {
            id: "intro",
            layout: "image-right",
            notes: "Not on stage",
            elements: [
              { id: "title", type: "text", text: "# Spring fieldwork" },
              {
                id: "summary",
                type: "text",
                text: "## Three habitats\n\nMarsh, stream and forest surveys begin in **April**.",
                style: { size: 36, color: "accent" },
              },
              {
                id: "photo",
                type: "image",
                src: "images/marsh.svg",
                fit: "cover",
              },
              {
                id: "sun",
                type: "shape",
                shape: "ellipse",
                fill: "#ffdc86",
                x: 990,
                y: 232,
                w: 108,
                h: 108,
              },
            ],
          },
          {
            id: "stream",
            layout: "section",
            elements: [
              { id: "stream-title", type: "text", text: "# Stream survey" },
            ],
          },
          {
            id: "forest",
            layout: "title",
            elements: [
              { id: "forest-title", type: "text", text: "# Forest survey" },
              { id: "trees", type: "image", src: "images/trees.svg" },
              ...[90, 370, 850].map((x) => ({
                id: `plot-${x}`,
                type: "shape",
                shape: "rect",
                x,
                y: 65,
                w: 150,
                h: 140,
              })),
            ],
          },
        ],
      };
      const command = `cd ${JSON.stringify(item.repo_path)} && mkdir images && cat > slides.json <<'JSON'
${JSON.stringify(deck)}
JSON
cat > images/marsh.svg <<'SVG'
<svg xmlns="http://www.w3.org/2000/svg" width="650" height="480" viewBox="0 0 650 480"><path fill="#b8dedc" d="M0 0H650V480H0Z"/><path fill="#46897e" d="M0 110Q220 200 300 300T650 340V480H0Z"/><path fill="#114940" d="M0 420Q320 400 650 180V480H0Z"/></svg>
SVG
cat > images/trees.svg <<'SVG'
<svg xmlns="http://www.w3.org/2000/svg" width="480" height="320"><path fill="#d5e6f4" d="M0 0H480V320H0Z"/><path fill="#347d6b" d="M0 320L120 60L240 320L360 60L480 320Z"/></svg>
SVG
git add -A && git commit -m 'Publish field notes'`;
      await fx.agents.sayDurable(
        agent,
        "Create a slide deck about spring fieldwork.",
        `[Field notes](#artifact=${item.id})`,
        [
          fauxAssistantMessage(fauxToolCall("bash", { command }), {
            stopReason: "toolUse",
          }),
        ],
      );
      const { version } = await artifacts.get(dirs, agent, item.id);
      return { agent, id: item.id, version };
    },
    "seed-artifact-app": async (body) => {
      const reader = body.reader;
      const owner = body.agent || rootAgentId();
      const item = await artifacts.create(dirs, {
        owner,
        title: "Browser app",
      });
      const repo = String(item.repo_path);
      await Bun.write(
        join(repo, "index.html"),
        '<!doctype html><link rel="stylesheet" href="./style.css"><img src="./dot.png" alt="dot"><button id="count">0</button><button id="boom">Break</button><script type="module" src="./app.ts"></script>' +
          (reader === "long"
            ? Array.from(
                { length: 100 },
                (_, i) =>
                  `<section style="padding:16px;border-bottom:1px solid var(--border)"><h2>Artifact section ${i + 1}</h2><p>A full-width reading surface with one continuous scroll.</p></section>`,
              ).join("")
            : reader === "viewport"
              ? '<main style="height:100vh">Viewport-sized app</main><p>App footer</p>'
              : reader === "fill"
                ? '<meta name="recurse-fill-pane"><main id="slide" style="position:fixed;top:0;left:0;width:min(100vw,calc(100vh*1512/982));aspect-ratio:1512/982;background:var(--accent)">Slide</main>'
                : ""),
      );
      await Bun.write(
        join(repo, "style.css"),
        "#count { color: rgb(0, 128, 0); border: 2px solid var(--accent) }",
      );
      await Bun.write(join(repo, "dot.png"), PNG_1X1);
      await Bun.write(
        join(repo, "app.ts"),
        'const button = document.getElementById("count")!;\nbutton.onclick = () => (button.textContent = String(Number(button.textContent) + 1));\ndocument.getElementById("boom")!.onclick = () => {\n  throw new TypeError("the chart data is null");\n};\ndocument.body.dataset.ready = "1";\n',
      );
      const published = await artifacts.publish(dirs, owner, String(item.id));
      await seedHistory(
        owner,
        [fauxAssistantMessage(`[Browser app](#artifact=${item.id})`)],
        { replace: true },
      );
      const sourceId = "artifact-link-source";
      await once({ agent: sourceId }, () =>
        create(sourceId, "Artifact links", owner),
      );
      const shared = `[Shared](#agent=${owner}&artifact=${item.id})`;
      await seedHistory(sourceId, [fauxAssistantMessage(shared)], {
        replace: true,
      });
      return { ...published, cwd: repo };
    },
    "publish-review-artifact": async (body) => {
      const { agent, id, markdown, publishedAt } = body as {
        agent: string;
        id?: string;
        markdown: string;
        publishedAt?: string;
      };
      await once({ agent }, () =>
        create(agent, "Artifact review", rootAgentId()),
      );
      const item = id
        ? await artifacts.get(dirs, agent, id)
        : await artifacts.create(dirs, { owner: agent, title: "Review plan" });
      await Bun.write(join(String(item.repo_path), "index.md"), markdown);
      const published = await artifacts.publish(
        publishedAt ? { ...dirs, now: () => new Date(publishedAt) } : dirs,
        agent,
        String(item.id),
      );
      return { id: String(item.id), version: String(published.version) };
    },
    "seed-saved-app-state": async ({ draft }) => {
      const owner = rootAgentId();
      const app = await artifacts.create(dirs, {
        owner,
        title: "Saved counter",
      });
      if (draft) return { ...app };
      await Bun.write(
        join(String(app.repo_path), "index.html"),
        Bun.file(
          new URL("../../fixtures/saved_app_state.html", import.meta.url),
        ),
      );
      return { ...(await artifacts.publish(dirs, owner, String(app.id))) };
    },
    "run-artifact-tool": async ({ action, id, replacement }) => {
      const actor = `artifact-tool-${hex(8)}`;
      const scratch = await mkdtemp(join(tmpdir(), "browser-saved-app-"));
      try {
        await Bun.write(
          instance.config.safetyReview.settingsPath,
          JSON.stringify({ model: "browser-reviewer/faux-1" }),
        );
        await create(actor, "Artifact tool", null);
        const args = {
          action,
          ...(id !== undefined && { id }),
          ...(action === "list" && { all: true }),
          ...(action === "create" && {
            title: "Notes",
            from_file: join(scratch, "index.md"),
          }),
          ...(replacement !== undefined && {
            set_file: join(scratch, "state.json"),
          }),
        };
        if (action === "create")
          await Bun.write(join(scratch, "index.md"), "# Notes\n");
        if (replacement !== undefined) {
          await Bun.write(args.set_file!, JSON.stringify(replacement));
        }
        let result: unknown;
        script(actor).setResponses([
          fauxAssistantMessage([fauxToolCall("artifact", args)], {
            stopReason: "toolUse",
          }),
          (request) => {
            result = request.messages.findLast(
              (message) =>
                message.role === "toolResult" &&
                message.toolName === "artifact",
            );
            return fauxAssistantMessage("Finished using the Artifact tool.");
          },
        ]);
        const request =
          action === "delete"
            ? `Delete Artifact ${id}.`
            : action === "create"
              ? "Create an Artifact."
              : action === "list"
                ? "List all Artifacts."
                : replacement === undefined
                  ? "Read the saved App state."
                  : "Replace the saved App state with the supplied JSON.";
        await submitDurable(
          actor,
          `## Message\n[recurse-origin: operator]\n${request}`,
        );
        return { result };
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },
    "revise-artifact-app": async (body) => {
      const id = body.id;
      const item = await artifacts.get(dirs, rootAgentId(), id);
      await Bun.write(
        join(String(item.repo_path), "revision.txt"),
        "New version",
      );
      return { ...(await artifacts.publish(dirs, rootAgentId(), id)) };
    },
  };
}
