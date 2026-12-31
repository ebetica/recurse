import type { BrowserTest } from "./harness";
import { heavySlot } from "../dev/heavy_slot";
import { browserArguments, runBrowserGroups } from "./parallel";
import { tests as remoteSidebar } from "./test_remote_sidebar";
import { tests as sidebar } from "./test_sidebar";
import { tests as sidebarTags } from "./test_sidebar_tags";
import { tests as unreadSidebar } from "./test_unread_sidebar";
import { tests as themes } from "./test_themes";
import { tests as layoutWait } from "./test_layout_wait";
import { tests as changes } from "./test_changes_expand";
import { tests as header } from "./test_header";
import { tests as activeAgents } from "./test_active_agents";
import { tests as paneChrome } from "./test_pane_chrome";
import { tests as dockLayout } from "./test_dock_layout";
import { tests as paneHotkeys } from "./test_pane_hotkeys";
import { tests as panePowerbar } from "./test_pane_powerbar";
import { tests as changesComments } from "./test_changes_comments";
import { tests as prDiff } from "./test_pr_diff";
import { tests as prReferences } from "./test_pr_references";
import { tests as compact } from "./test_compact_rows";
import { tests as failed } from "./test_failed_send_hold";
import { tests as hold } from "./test_hold_confirm";
import { tests as stopConfirm } from "./test_stop_confirm";
import { tests as recovery } from "./test_recovery";
import { tests as wake } from "./test_wake";
import { tests as settings } from "./test_settings";
import { tests as settingsEffortLevels } from "./test_settings_effort_levels";
import { tests as settingsSignIn } from "./test_settings_sign_in";
import { tests as twoFactor } from "./test_two_factor";
import { tests as notifications } from "./test_notification_clicks";
import { tests as remotes } from "./test_remotes";
import { tests as settingsSync } from "./test_settings_sync";
import { tests as settingsUpdates } from "./test_settings_updates";
import { tests as pagePlugins } from "./test_page_plugins";
import { tests as settingsSubpages } from "./test_settings_subpages";
import { tests as mcpSettings } from "./test_mcp_settings";
import { tests as composer } from "./test_composer";
import { tests as composerEffort } from "./test_composer_effort";
import { tests as safety } from "./test_safety";
import { tests as newAgentFocus } from "./test_new_agent_focus";
import { tests as agentNavigation } from "./test_agent_navigation";
import { tests as conversationTitle } from "./test_conversation_title";
import { tests as firstLoad } from "./test_first_load";
import { tests as mobileLayout } from "./test_mobile_layout";
import { tests as touchFeedback } from "./test_touch_feedback";
import { tests as slides } from "./test_slides";
import { tests as slideEditor } from "./test_slide_editor";
import { tests as panesArtifacts } from "./test_panes_artifacts";
import { tests as docsEditor } from "./test_docs_editor";
import { tests as artifactUpdates } from "./test_artifact_updates";
import { tests as artifactVisit } from "./test_artifact_visit";
import { tests as artifactAppState } from "./test_artifact_app_state";
import { tests as artifactThreads } from "./test_artifact_threads";
import { tests as commentSync } from "./test_artifact_comment_sync";
import { tests as commentBar } from "./test_artifact_comment_bar";
import { tests as commentRecovery } from "./test_artifact_comment_recovery";
import { tests as artifactImageComments } from "./test_artifact_image_comments";
import { tests as files } from "./test_files";
import { tests as filesNavigation } from "./test_files_navigation";
import { tests as filesViewers } from "./test_files_viewers";
import { tests as filesDocuments } from "./test_files_documents";
import { tests as filesComments } from "./test_files_comments";
import { tests as docReview } from "./test_doc_review";
import { tests as windowSelection } from "./test_window_selection";
import { tests as explorer } from "./test_explorer";
import { tests as explorerSearch } from "./test_explorer_search";
import { tests as markdownEditor } from "./test_markdown_editor";
import { tests as fileEdit } from "./test_file_edit";
import { tests as remoteExplorer } from "./test_remote_explorer";
import { tests as visibleAttachments } from "./test_visible_attachments";
import { tests as chatSelection } from "./test_chat_selection";
import { tests as artifactSelection } from "./test_artifact_selection";
import { tests as longSelection } from "./test_long_selection";
import { tests as platformCommands } from "./test_platform_commands";
import { tests as sideHistory } from "./test_side_history";
import { tests as sideCard } from "./test_side_card";
import { tests as waitingTakeover } from "./test_waiting_takeover";
import { tests as steers } from "./test_steers";
import { tests as turns } from "./test_turns";
import { tests as focusedSettle } from "./test_focused_settle";
import { tests as thread } from "./test_thread";
import { tests as threadFocus } from "./test_thread_focus";
import { tests as messageMarkdown } from "./test_message_markdown";
import { tests as imageDrawing } from "./test_image_drawing";
import { tests as imageSend } from "./test_image_send";
import { tests as imageBoxCrops } from "./test_image_box_crops";
import { tests as http } from "./test_http";
import { tests as modelResponse } from "./test_model_response";
import { tests as providerReplay } from "./test_provider_replay";
import { tests as imageSwipe } from "./test_image_swipe";
import { tests as threadEdges } from "./test_thread_edges";
import { tests as durable } from "./test_durable";
import { tests as blockedPrompt } from "./test_blocked_prompt";
import { tests as questions } from "./test_questions";
import { tests as thinking } from "./test_thinking";
import { tests as liveTools } from "./test_live_tools";
import { tests as artifactCheck } from "./test_artifact_check";
import { tests as permissionSets } from "./test_permission_sets";
import { tests as environments } from "./test_environments";
import { tests as personNames } from "./test_person_names";
import { tests as shareLinks } from "./test_share_links";

export const groups: Array<[string, BrowserTest[]]> = [
  ["sidebar", [...sidebar, ...unreadSidebar]],
  ["sidebar-tags", sidebarTags],
  ["remote-sidebar", remoteSidebar],
  ["themes", themes],
  ["layout-wait", layoutWait],
  ["header", header],
  ["active-agents", activeAgents],
  ["pane-chrome", paneChrome],
  ["pane-hotkeys", [...dockLayout, ...paneHotkeys]],
  ["pane-powerbar", panePowerbar],
  ["changes-expand", changes],
  ["changes-comments", changesComments],
  ["pr-diff", prDiff],
  ["pr-references", prReferences],
  ["compact-rows", compact],
  ["failed-send-hold", failed],
  ["hold-confirm", [...hold, ...stopConfirm]],
  ["recovery", recovery],
  ["wake", wake],
  ["settings", settings],
  ["settings-effort-levels", settingsEffortLevels],
  ["settings-sign-in", settingsSignIn],
  ["two-factor", twoFactor],
  ["notifications", notifications],
  ["remotes", remotes],
  ["settings-sync", settingsSync],
  ["settings-updates", settingsUpdates],
  ["settings-subpages", settingsSubpages],
  ["page-plugins", pagePlugins],
  ["mcp-settings", mcpSettings],
  ["permission-sets", permissionSets],
  ["environments", environments],
  ["share-links", shareLinks],
  ["person-names", personNames],
  ["composer", [...composer, ...composerEffort]],
  ["safety", safety],
  ["new-agent-focus", [...newAgentFocus, ...agentNavigation]],
  ["conversation-title", conversationTitle],
  ["first-load", firstLoad],
  ["mobile-layout", [...mobileLayout, ...touchFeedback]],
  [
    "panes-artifacts",
    [
      ...panesArtifacts,
      ...artifactUpdates,
      ...artifactVisit,
      ...artifactAppState,
    ],
  ],
  ["docs-editor", docsEditor],
  ["slides", slides],
  ["slide-editor", slideEditor],
  ["artifact-comment-recovery", [...commentSync, ...commentRecovery]],
  ["artifact-image-comments", artifactImageComments],
  ["artifact-comments", [...artifactThreads, ...commentBar]],
  ["files", [...files, ...filesNavigation]],
  ["files-viewers", [...filesViewers, ...filesDocuments]],
  ["files-comments", [...filesComments, ...docReview]],
  ["explorer", explorer],
  ["explorer-search", explorerSearch],
  ["markdown-editor", markdownEditor],
  ["file-edit", fileEdit],
  ["remote-explorer", remoteExplorer],
  ["visible-attachments", visibleAttachments],
  ["selection-comments", [...chatSelection, ...artifactSelection]],
  ["window-selection", [...windowSelection, ...longSelection]],
  ["platform-commands", [...platformCommands, ...sideHistory, ...sideCard]],
  ["waiting-takeover", waitingTakeover],
  ["steers", steers],
  ["turns", turns],
  ["focused-settle", focusedSettle],
  ["thread", thread],
  ["thread-focus", threadFocus],
  ["message-markdown", messageMarkdown],
  ["image-drawing", imageDrawing],
  ["image-send", imageSend],
  ["image-box-crops", imageBoxCrops],
  ["http", http],
  ["image-swipe", imageSwipe],
  ["thread-edges", threadEdges],
  ["durable", [...durable, ...blockedPrompt]],
  ["questions", questions],
  ["thinking", thinking],
  ["model-response", modelResponse],
  ["provider-replay", providerReplay],
  ["live-tools", liveTools],
  ["artifact-check", artifactCheck],
];
if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    console.log(`Usage: bun tests/mobile_browser/index.ts [--workers N] [group ...]
  RECURSE_BROWSER_SCREENSHOT_DIR=<directory> saves opt-in PNGs from supported tests.`);
    process.exit(0);
  }
  const { workers, names } = browserArguments(args);
  const unknown = names.filter(
    (name) => !groups.some(([label]) => label === name),
  );
  if (unknown.length)
    throw Error(`unknown browser groups: ${unknown.join(", ")}`);
  await heavySlot(`browser tests ${names.join(" ")}`);
  await runBrowserGroups(
    names.length ? groups.filter(([label]) => names.includes(label)) : groups,
    workers,
    import.meta.filename,
  );
}
