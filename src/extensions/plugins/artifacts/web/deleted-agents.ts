// Artifacts whose agent was deleted. A row opens one in the current conversation, where it can be deleted.
import { page } from "./services.js";
import type { ApiRoutes } from "../addresses";
import type { SettingsDetail } from "recurse/plugin";
import { lineIcon } from "recurse/ui";

export function registerDeletedAgents() {
  page.wrap(
    "settings.sections",
    (next) => (remote) =>
      next(remote).map((section) =>
        section.cat === "agents" && section.title === "Deleted agents"
          ? {
              ...section,
              build(body, detail) {
                section.build(body, detail);
                const row = document.createElement("div");
                body.append(row);
                buildArtifacts(row, detail, remote);
              },
            }
          : section,
      ),
  );
}

function buildArtifacts(
  body: HTMLElement,
  settingsDetail: SettingsDetail,
  remote: string,
): void {
  const list = document.createElement("div");
  list.className = "group";
  const message = document.createElement("p");
  message.className = "msg";
  message.setAttribute("role", "status");
  body.append(list, message);
  let value = "";
  body.hidden = true;
  const detail = settingsDetail("Artifacts", () => value, body);
  const seen = new IntersectionObserver(
    ([end]) => {
      if (!end!.isIntersecting) return;
      seen.disconnect();
      void load(limit * 2);
    },
    { rootMargin: "100% 0px" },
  );
  let limit = 100;
  const shown = new Set<string>();
  const load = async (count: number) => {
    try {
      const response = await page
        .remote<ApiRoutes>(remote)
        .call("GET /api/settings/deleted-agents-artifacts", {
          query: { limit: String(count) },
        });
      if (!response.ok) throw new Error(String(response.status));
      const { artifacts, more = 0, unreadable } = await response.json();
      limit = count;
      value = artifacts.length
        ? `${artifacts.length + more}`
        : unreadable
          ? "Couldn’t read"
          : "None";
      message.textContent = [
        unreadable && `Couldn’t read ${unreadable} more.`,
        !artifacts.length && !unreadable && "None",
      ]
        .filter(Boolean)
        .join(" ");
      // Appending keeps keyboard focus on the row that has it.
      list.append(
        ...artifacts
          .filter((item) => !shown.has(item.id))
          .map((item) => {
            shown.add(item.id);
            const row = document.createElement("a");
            row.className = "settings-row";
            row.href = `#agent=${item.owner}&artifact=${item.id}`;
            const label = document.createElement("span");
            label.className = "settings-row-label";
            label.textContent = item.title;
            const chevron = document.createElement("span");
            chevron.className = "settings-row-chevron";
            chevron.innerHTML = lineIcon("m9 6 6 6-6 6");
            row.append(label, chevron);
            // The link navigates first, so closing Settings doesn't step back over it.
            row.onclick = () =>
              void setTimeout(() =>
                document.getElementById("settings-close")!.click(),
              );
            return row;
          }),
      );
      if (more) seen.observe(message);
    } catch {
      value = "Couldn’t load";
      message.className = "msg err";
      message.textContent =
        "Couldn’t load Artifacts from deleted agents. Reopen Settings to try again.";
    }
    body.hidden = value === "None";
    detail.refresh();
  };
  void load(limit);
}
