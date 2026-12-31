// The Tips pane's fixed list, in display order. Each tip leads with what to ask
// an agent, then names where the same thing is in the app.

export type TipControl =
  | "find-agent"
  | "effort"
  | "btw"
  | "skills"
  | "changes"
  | "artifacts"
  | "shortcuts"
  | "settings-appearance"
  | "settings-access"
  | "settings-agents";

type TipDevice = "desktop" | "phone";

export interface Tip {
  /** Stable key for the seen list; never reuse one for different text. */
  id: string;
  area: string;
  title: string;
  text: string;
  /** Tips about one kind of device are skipped on the other. */
  device?: TipDevice;
  /** A request typed into a new agent's or this agent's message box. */
  ask?: { where: "new" | "this"; request: string };
  /** The app control the tip's second button opens. */
  control?: TipControl;
}

const TIPS: readonly Tip[] = [
  {
    id: "sidebar-script",
    area: "Organize",
    title: "Your sidebar is a script",
    text: "Ask an agent to rearrange your sidebar, for example “group my agents by project, with the ones waiting on me at the top”. The sidebar is a short script, and the agent writes a new one for you. You can also see the script, undo a change or go back to the original in Settings → Appearance → Sidebar.",
    ask: {
      where: "new",
      request:
        "Change my sidebar script to group agents by project, with a Needs you section at the top.",
    },
    control: "settings-appearance",
  },
  {
    id: "token-usage",
    area: "Agents and skills",
    title: "See how many tokens a tree used",
    text: "Tap the context bar under the message box (Shift+C on a computer). Token usage shows the tokens this agent, its live subagents and its deleted subagents have used, and their total. Clear and compaction don't reset the counts.",
  },
  {
    id: "your-name",
    area: "Organize",
    title: "Use Recurse with other people",
    text: "People who can send messages through a share link are asked for a name. Messages and comments show it, so you and the agent can tell people apart. A name is only a label and gives no access. When a named person or a guest has a chat open, their initial shows beside the chat title; select it to see who is in which agent. To show your own name, set it in Settings → Access → Your name.",
  },
  {
    id: "projects",
    area: "Organize",
    title: "Group agents by project",
    text: "Ask an agent to set up a project sidebar. The optional example groups top-level agents into Active, Inbox and Archive for each project. Use Tag… to assign an agent to a project, or use New agent in a project heading to start there. Tags stay hidden in the default sidebar.",
    ask: {
      where: "new",
      request:
        "Set up the example project sidebar, or make a similar layout if the example isn't available. Ask me for my project names first.",
    },
  },
  {
    id: "needs-you",
    area: "Organize",
    title: "Let agents flag you",
    text: "Ask a top-level agent to tag itself needs-you when it needs an answer. With the example project sidebar installed, that puts it in the Needs you section at the top, even if it was archived. Untag clears the flag once you've replied.",
    ask: {
      where: "this",
      request:
        "Whenever you're blocked waiting on me, tag yourself needs-you, and remove the tag once I've answered.",
    },
  },
  {
    id: "pin-snooze-archive",
    area: "Organize",
    title: "Pin, snooze and archive",
    text: "In the default sidebar, hover over an Inbox row (or hold it on a phone) to pin, snooze or archive the agent. An archived agent comes back when it replies, and a snoozed one when its snooze ends. The Inbox heading’s Archive idle > 1 day action archives Inbox agents that have been idle for more than a day.",
  },
  {
    id: "sidebar-swipes",
    area: "Organize",
    title: "Swipe an agent for actions",
    text: "In the default Inbox, swipe a row left for Archive, Delete and More. A full left swipe archives it; use Restore in Archive to bring it back. Swipe right for Read or Unread and Pin. Ask an agent to change the swipe actions in your sidebar script.",
    device: "phone",
    ask: {
      where: "new",
      request:
        "Help me customize which actions appear when I swipe agents in the sidebar.",
    },
  },
  {
    id: "jump",
    area: "Organize",
    title: "Jump to any agent",
    text: "Press f and type part of an agent’s name. Use j and k to move through the list, h to fold subagents and l to unfold them. Press l on the selected agent to keep its subagents visible when you move on.",
    device: "desktop",
    control: "find-agent",
  },
  {
    id: "sidebar-levels",
    area: "Organize",
    title: "Keep subagents in view",
    text: "Select an agent to see its subagents. In Settings → Appearance → Sidebar, set Subagent levels shown automatically to 1 to see the first level under every top-level agent, or 0 to follow your selection.",
    control: "settings-appearance",
  },
  {
    id: "effort",
    area: "Agents and skills",
    title: "Pick the effort level",
    text: "Select the model name below the message box to choose an effort level, including before you send the first message to a new agent. On desktop, e opens it for agents on this Recurse. Change what each level uses in Settings → Models → Effort levels. Existing conversations keep their model and reasoning until you choose an effort level again.",
    ask: {
      where: "this",
      request: "Start the subagents for routine work at effort level 2.",
    },
    control: "effort",
  },
  {
    id: "memory",
    area: "Agents and skills",
    title: "Agents remember",
    text: "Ask an agent to remember something, for example “remember that I deploy from the release branch”. With the Memory plugin on, it can save a note for itself, its tree or all agents.",
    ask: { where: "this", request: "Remember that " },
  },
  {
    id: "skills",
    area: "Agents and skills",
    title: "Teach agents your workflows",
    text: "When you notice yourself explaining the same steps twice, ask an agent to turn them into a skill: a Markdown file of instructions agents read when they need them. You can also type / in the message box to see and use the skills you have.",
    ask: {
      where: "this",
      request: "Turn what we just did into a skill I can reuse.",
    },
    control: "skills",
  },
  {
    id: "goal",
    area: "Agents and skills",
    title: "Keep an agent on a goal",
    text: "Ask an agent to keep working toward a goal and set a reminder to continue if it stops early. If you've installed the optional goal skill, try /skill:goal all tests pass.",
    ask: {
      where: "new",
      request:
        "Ask me what goal I want to reach, then set up reminders to keep working until it's met.",
    },
  },
  {
    id: "schedule",
    area: "Agents and skills",
    title: "Run something on a schedule",
    text: "Ask an agent to “check the deploy every 10 minutes and tell me if anything breaks”. It can schedule the checks in the background. If you've installed the optional loop skill, try /skill:loop every 10 minutes check the deploy.",
    ask: {
      where: "this",
      request:
        "Every 10 minutes, check the deploy and tell me if anything breaks.",
    },
  },
  {
    id: "subagents",
    area: "Agents and skills",
    title: "Split work across subagents",
    text: "Ask an agent to split a task across subagents. If they’ll edit code, ask for a separate copy for each so they can work independently.",
    ask: {
      where: "this",
      request:
        "Split this across subagents, one worktree each, and open a pull request for each part.",
    },
  },
  {
    id: "subagent-reports",
    area: "Agents and skills",
    title: "Read subagent reports",
    text: "Check the activity summary to see how many agents started. In the conversation, select the preview beside an agent’s name to read its messages. Select a linked name to open that agent’s conversation.",
  },
  {
    id: "choose-permissions",
    area: "Agents and skills",
    title: "Limit what an agent can do",
    text: "Add a permission set in Settings → Agents → Permissions. Under New agent, choose Permissions before sending your first message. You can also ask for a read-only subagent. A subagent starts with no more access than the agent that created it. Select the set’s name above a conversation to see what that agent may do and take things back. While the Sandbox plugin is on, a set can also limit which websites, memory and processor cores commands use.",
    ask: {
      where: "this",
      request: "Start a read-only subagent to review this change.",
    },
  },
  {
    id: "permission-requests",
    area: "Agents and skills",
    title: "Answer a request for more access",
    text: "When an agent asks for more access, check the list and the reason on the card above the message box. Allow once lasts until the run ends. Always allow grants access to that agent from now on. Always allow for this tree, when offered, includes every agent in the tree. Choose Deny to keep the current limits.",
  },
  {
    id: "plugins",
    area: "Agents and skills",
    title: "Turn features on or off",
    text: "In Settings → Plugins, turn features such as Side chats, Memory and Artifacts on or off. The “Explorer and attach button” plugin lets you edit files and attach them by choosing +, pasting or dragging. Turning a plugin off keeps its saved data.",
  },
  {
    id: "own-plugins",
    area: "Agents and skills",
    title: "Change Recurse with a plugin",
    text: "Ask an agent to write a plugin, for example to add a model provider or a way to sign in. To install one from a Git address or folder, use Settings → Plugins → Add a plugin. Only install plugins you trust: they can read and change everything in Recurse. If one stops working, ask an agent to check its recent errors.",
  },
  {
    id: "take-over",
    area: "Agents and skills",
    title: "Talk to a subagent yourself",
    text: "Ask an agent to start a subagent you'll talk to yourself: its replies come to you instead of its parent. To take over an existing subagent, use Take over in the right-hand rail (Take control under More actions on a phone). On desktop, m does the same for agents on this Recurse. Use the same control to hand it back. Top-level agents have no parent, so they cannot be taken over.",
    ask: {
      where: "this",
      request: "Start a subagent I can talk to directly, and tell me its name.",
    },
  },
  {
    id: "background",
    area: "Agents and skills",
    title: "Long commands run in the background",
    text: "Ask an agent to watch a build or a log and let you know when it finishes. Commands, scripts and file searches that take more than ten seconds normally keep running in the background and notify the agent when they finish. Select the terminal icon above the message box to see the commands still running.",
    ask: {
      where: "this",
      request: "Watch CI for your branch and tell me as soon as it finishes.",
    },
  },
  {
    id: "search",
    area: "Agents and skills",
    title: "Search old conversations",
    text: "Can't remember where you discussed something? Ask an agent to search past conversations: its own, its whole tree, or every agent, including deleted ones whose history is still kept.",
    ask: { where: "new", request: "Search my past conversations for " },
  },
  {
    id: "safety",
    area: "Agents and skills",
    title: "Check safety review",
    text: "Safety review checks whether actions like running a command or editing a file fit what you asked for. If it blocks an action you intended, describe what you want in your own message to the agent. Check whether review is on for this conversation by opening the model name below the message box. Turning off Safety review in Settings → Plugins turns it off for every agent.",
  },
  {
    id: "box-comments",
    area: "Comments",
    title: "Point at part of an image or PDF",
    text: "Hold Cmd (Ctrl on Windows and Linux) and drag a box on an image in the image tab or a Doc. In a Files PDF, just drag. On a phone, hold, then drag. Tap a box to open its comment. Doc comments stay with the picture when you zoom in. You can edit drafts before submitting.",
  },
  {
    id: "unsent-notes",
    area: "Comments",
    title: "Return to unsent comments",
    text: "Switch agents or reload this tab without losing a comment you’re typing. Return to the file or Changes to send it. If the source is gone, open the unsent comment count above the message box to copy your notes.",
  },
  {
    id: "batch-comments",
    area: "Comments",
    title: "Send comments in one go",
    text: "In an Explorer text file, press Cmd+Enter (Ctrl+Enter on Windows and Linux) while writing a new comment to add it to a batch. Press it again when you're not editing a comment to send the batch in one message.",
    device: "desktop",
  },
  {
    id: "doc-selection",
    area: "Comments",
    title: "Comment on a Doc",
    text: "While reading, select a passage, write a note and choose Comment. It stays your unsent draft, which you can edit or delete, until you choose Submit in the comment bar. If your connection is slow or lost, keep going: your changes are kept in this browser and saved when it returns. Submit sends all your unsent comments and replies to the agent in one message, and marks each one sent with a check. The passage stays highlighted with your comment beside it until someone resolves it, even after the Doc changes. Select a highlight, or use Previous comment and Next comment, to open a comment.",
  },
  {
    id: "artifact-comment-replies",
    area: "Comments",
    title: "Reply to and resolve comments",
    text: "Agents can comment on a passage in a Doc, reply in a thread and resolve it when they finish. Choose Reply to answer in the thread; your reply waits for Submit like a new comment. Choose Resolve to remove the comment and its highlight, and Undo to reopen it.",
    ask: {
      where: "this",
      request:
        "Reply to my open comments on this Artifact and resolve the ones you have handled.",
    },
    control: "artifacts",
  },
  {
    id: "changes",
    area: "Comments",
    title: "Review code changes",
    text: "Ask an agent to open a pull request when its work is ready. Changes shows the selected pull request alongside any uncommitted work. Select a line number to comment, or drag across numbers on desktop to comment on a range. To switch pull requests, open the comparison menu at the top of Changes or press Shift+P on desktop.",
    ask: { where: "this", request: "Open a pull request for your changes." },
    control: "changes",
  },
  {
    id: "explorer-selection",
    area: "Comments",
    title: "Comment on a file in Explorer",
    text: "Open Explorer from the right-hand rail or, on a phone, More actions. Find a file by name and select text to comment. For Markdown lines, choose Edit → Source first. For HTML, choose Source.",
  },
  {
    id: "large-uploads",
    area: "Conversations",
    title: "Attach files up to 10 GB",
    text: "Drag files onto the message box, paste them, or choose + in the message box. On a phone, + offers Photos, Camera and Files. Each file can be up to 10 GB. You can send right away: the message appears in the chat, and goes to the agent once its files are uploaded. The agent gets the file's path, not its contents, so it reads only what it needs.",
  },
  {
    id: "btw",
    area: "Conversations",
    title: "Ask in side chat with /btw",
    text: "In a conversation on this Recurse, type a question, then hold Send and choose Ask in side chat on a phone, or press Cmd+Enter (Ctrl+Enter on Windows and Linux) on a computer. You can also type /btw before the question. The read-only side chat starts with the agent's context while the main conversation keeps working. On a phone, tap the bubble to collapse or reopen the chat. Drag it to Remove bubble to hide it. Find it again under More actions → Side conversations.",
    control: "btw",
  },
  {
    id: "hook-changed-call",
    area: "Conversations",
    title: "See what a hook changed",
    text: "When a hook changes a tool call before it runs, open the tool's row: under the call the agent made, Ran as changed by a hook shows what actually ran. Only you see this; the agent sees its own call and the result.",
    ask: {
      where: "new",
      request:
        "Write me a local hook that adds --no-pager to git log commands, and explain how it works.",
    },
  },
  {
    id: "hook-added-text",
    area: "Conversations",
    title: "See what a hook told the agent",
    text: "When a hook adds text for the agent at the start of a turn, an Added by hook line appears under your message. Tap it to see the exact text the agent was sent, and any environment variables the hook set for the agent's commands.",
    ask: {
      where: "new",
      request:
        "Write me a local hook that tells you the current git branch at the start of each turn, and explain how it works.",
    },
  },
  {
    id: "mcp-sign-in",
    area: "Conversations",
    title: "Sign in from chat",
    text: "Ask an agent to use a configured MCP server. If it needs access, check the server name and host on the card and sign in. Recurse tells that agent to continue.",
  },
  {
    id: "steer",
    area: "Conversations",
    title: "Steer an agent while it works",
    text: "You don't have to wait for an agent to finish. Send a message while it's working to steer its next steps. To interrupt the turn instead, use Stop, or press q twice on desktop after leaving the message box.",
  },
  {
    id: "read-activity",
    area: "Conversations",
    title: "Read what an agent is doing",
    text: "While an agent is working, select Thinking or Waiting below the message box to see its latest thought. Select anywhere else to hide it. The person icon lists active subagents. In the conversation, select Expand all under a reply to see its activity, then open a Thought for … row or a command for details.",
  },
  {
    id: "revive",
    area: "Conversations",
    title: "Bring back a deleted agent",
    text: "Deleted an agent too soon? Ask an agent to revive it, for example “revive the agent that was fixing the login page”. History is kept for the days set in Settings → Agents → Deleted agents → History. On this Recurse, you can also type /revive to pick from deleted agents in the message box. Use /compact to summarize older history or /clear to start fresh.",
    ask: {
      where: "new",
      request: "Revive the deleted agent that was working on ",
    },
  },
  {
    id: "model-input",
    area: "Conversations",
    title: "Inspect instructions and delivered input",
    text: "Open System prompt at the top of the conversation to read the standing instructions. Open the token usage button below a reply for model usage and cost. Choose View delivered input there when available to read the message sent to the model.",
  },
  {
    id: "artifact-kinds",
    area: "Conversations",
    title: "Artifacts: Docs, Slides and Apps",
    text: "Ask an agent for a Doc you can edit, Slides you can present or an App you can run. Open Artifacts to find them again. A link to one opens it from any conversation, and deleting the agent that made it keeps it. Find those in Settings → Agents → Deleted agents → Artifacts.",
    ask: { where: "this", request: "Put that in an Artifact." },
    control: "artifacts",
  },
  {
    id: "restore-artifact",
    area: "Conversations",
    title: "Restore an earlier draft",
    text: "Open Version history and select a version. Expand a group of autosaves to find a particular edit. Reopen Version history and choose Restore this version to make it the newest version without losing later work.",
    control: "artifacts",
  },
  {
    id: "reply-code-and-tables",
    area: "Conversations",
    title: "Read tables and code full screen",
    text: "Choose Expand table or Expand code above a table or code block in a reply. To copy just the code, choose Copy code.",
  },
  {
    id: "mermaid-diagrams",
    area: "Conversations",
    title: "Zoom in on a diagram",
    text: "Ask an agent for a Mermaid diagram in a reply or a Doc. Choose Open diagram to zoom in, then Fit to see the whole diagram again.",
    ask: {
      where: "this",
      request: "Show me how this works as a Mermaid diagram.",
    },
  },
  {
    id: "math-delimiters",
    area: "Conversations",
    title: "Write math with dollar signs",
    text: "Ask an agent to show an equation in a reply. In Chat replies, Docs, Slides and notebook Markdown, $x^2$ puts the math in the sentence and $$x^2$$ puts it on its own line.",
    ask: {
      where: "this",
      request: "Show me the quadratic formula and explain each term.",
    },
  },
  {
    id: "copy-reply",
    area: "Conversations",
    title: "Copy formatted text from chat",
    text: "Ask for a comparison table or a checklist in a reply. Select the text and copy it into a rich text editor to keep the formatting without copying the chat colors.",
  },
  {
    id: "doc-reading",
    area: "Conversations",
    title: "Read and edit a Doc",
    text: "Use the arrow beside a section to fold or unfold it. On the latest version, choose Edit at the bottom right and tap or click where you want to type. Changes save automatically. Choose Done to read again. The agent gets your edits on its next turn.",
    ask: {
      where: "this",
      request: "Put that draft in a Doc so I can edit it.",
    },
    control: "artifacts",
  },
  {
    id: "doc-source",
    area: "Conversations",
    title: "Switch between Markdown and formatted text",
    text: "While editing a Doc or a Markdown file in Explorer, choose Source beside Done to edit the Markdown directly. Choose Formatted to switch back.",
    control: "artifacts",
  },
  {
    id: "format-doc",
    area: "Conversations",
    title: "Format text in a Doc or Explorer",
    text: "While editing formatted text, select a phrase to format it or choose Comment. Press Alt+F10 to focus the toolbar. Type / on an empty line for headings and other styles.",
  },
  {
    id: "doc-review",
    area: "Conversations",
    title: "Review changes to a Doc",
    text: "In Version history, choose Show changes since previous version. Choose Reviewed to clear the highlights. If you and the agent edit the same passage at once, compare the two drafts and choose Keep mine or Use latest.",
    control: "artifacts",
  },
  {
    id: "doc-images",
    area: "Conversations",
    title: "Add an image to a Doc",
    text: "While editing a formatted Doc, paste an image or select text and choose More formatting → Insert image. On an empty line, type / for Insert image. The image saves with the page, so readers can see it when you share the Doc.",
    control: "artifacts",
  },
  {
    id: "share-artifact-version",
    area: "Conversations",
    title: "Share an Artifact",
    text: "In Artifacts, Copy link shares the version you’re viewing for 7 days, including its files and images. Readers see comments submitted on that version, even after you copy the link. Drafts, other versions and the conversation stay private. Revoke the view-only link in Settings → Access → Share links.",
    control: "artifacts",
  },
  {
    id: "artifact-pages",
    area: "Conversations",
    title: "Make a Doc with several pages",
    text: "Ask an agent for a guide in one Doc with an overview that links to separate pages. Use Overview to return to the first page or use your browser’s Back and Forward buttons to retrace your steps.",
    ask: {
      where: "this",
      request:
        "Make a Markdown guide in one Doc, with an overview that links to a separate page for each topic.",
    },
    control: "artifacts",
  },
  {
    id: "present-slides",
    area: "Conversations",
    title: "Present Slides",
    text: "Open a deck in Artifacts and choose Present. Tap to advance, swipe sideways or use the arrow keys. Spread two fingers to zoom in, drag to pan and pinch back to fit before swiping again. Choose Exit or press Escape to return.",
    ask: {
      where: "this",
      request: "Turn this into Slides in the Artifacts pane.",
    },
    control: "artifacts",
  },
  {
    id: "slide-edit-and-zoom",
    area: "Conversations",
    title: "Edit a slide",
    text: "Double-click or double-tap text to edit it. On a phone, spread two fingers to zoom in without moving items. Drag items to line them up or space them evenly. Hold Alt or Option to move them freely. Drag the handles to resize. Changes save automatically.",
    control: "artifacts",
  },
  {
    id: "build-slides",
    area: "Conversations",
    title: "Add a slide",
    text: "Choose New slide and pick a layout. Use Text box or Shape to add items, Insert image to reuse a picture from the deck, or Theme to choose a built-in or custom Recurse palette.",
    control: "artifacts",
  },
  {
    id: "artifact-app-state",
    area: "Conversations",
    title: "Make an App that saves your work",
    text: "Ask an agent to make a checklist or tracker as an App. An App built to save its data can remember your changes when you reopen it in the Artifacts pane, even after the agent publishes a new version.",
    ask: {
      where: "new",
      request:
        "Make a checklist App in the Artifacts pane that saves my items and remembers which ones I've checked when I reopen it.",
    },
    control: "artifacts",
  },
  {
    id: "artifact-app-message",
    area: "Agents and skills",
    title: "Answer an agent with an App",
    text: "Ask an agent for a form, picker or set of buttons as an App. When you click in the App, it can send your choice to the agent that made it. The message shows in the chat under the App’s name, and the agent doesn’t treat it as your permission.",
    ask: {
      where: "this",
      request:
        "Make an App in the Artifacts pane with buttons for the options you want me to choose from, and have it send you my choice.",
    },
    control: "artifacts",
  },
  {
    id: "explorer-code",
    area: "Conversations",
    title: "Edit code in Explorer",
    text: "Open a text file and type directly. For HTML, choose Source first. Use Cmd+F to find text and Cmd+S to save (Ctrl on Windows and Linux). Save tells the agent which file changed, not what you typed. To comment on saved code, select text and write in the comment box.",
  },
  {
    id: "save-markdown",
    area: "Conversations",
    title: "Edit Markdown in Explorer",
    text: "Open a .md file and choose Edit. Choose Done to read your draft without saving it. Unlike a Doc, the file changes only when you choose Save or press Cmd+S (Ctrl+S on Windows and Linux).",
  },
  {
    id: "markdown-paste",
    area: "Conversations",
    title: "Paste Markdown into a Doc or Explorer",
    text: "While editing formatted text, paste plain Markdown with a heading or list to see it formatted. Use Shift+Enter for a line break and Tab to move between table cells.",
  },
  {
    id: "explorer-file-and-media-previews",
    area: "Conversations",
    title: "Open files and images from replies",
    text: "Select a file path in a reply to open it. If Chat is wide enough, the first file opens beside it. Explorer previews PDFs, Office documents, audio and video. Images open in one tab. Use Left and Right or swipe sideways to browse images from the conversation, or from the folder if you opened an image in Explorer.",
  },
  {
    id: "image-fullscreen",
    area: "Conversations",
    title: "View an image full screen",
    text: "Select an image in Chat. For a figure in Markdown in Explorer or Files, double-click it or tap it on a phone. Scroll or pinch to zoom, then drag to move around. Choose Fit image to browse again. If you opened the image from a full-screen pane, Escape returns to that pane. Press Escape again to leave full screen. Use z to toggle full screen.",
  },
  {
    id: "conversation-error",
    area: "Conversations",
    title: "Find out why an agent stopped",
    text: "Open the conversation to read the error. On a computer, hover over the note for more details when available.",
  },
  {
    id: "blocked-message",
    area: "Conversations",
    title: "Remove blocked messages from context",
    text: "If a provider blocks your message, choose Remove from context beside the latest error. Failed turns since the last reply stay visible in Chat but won’t go to the model again.",
  },
  {
    id: "share",
    area: "Conversations",
    title: "Share a conversation tree",
    text: "Ask an agent for a share link to its tree, which is handy for picking up on another device. Share link in the right-hand rail (on a phone, under More actions) copies the same link. It still asks for your sign-in; to let someone else in, create a link under Settings → Access → Share links.",
    ask: { where: "this", request: "Give me a share link to your tree." },
  },
  {
    id: "offline",
    area: "Conversations",
    title: "Send without a connection",
    text: "Lost your connection? Send anyway. The message waits, shaded, and goes out by itself when you're back online.",
  },
  {
    id: "remotes",
    area: "Conversations",
    title: "Connect another Recurse",
    text: "Running Recurse on another computer too? Ask an agent to add it as a remote, then sign in to it under Settings → Access → Remotes. Its agents appear in your sidebar under its name, and they keep working when you close your laptop.",
    ask: {
      where: "new",
      request: "Add my other Recurse as a remote. Its address is ",
    },
    control: "settings-access",
  },
  {
    id: "api-keys",
    area: "Conversations",
    title: "Let a program drive an agent",
    text: "A chat bot or script can read and message one agent and its subagents through an API key. Create one under Settings → Access → API keys, or with ./recurse api-key add. The key is shown once; revoke it there when it's no longer needed.",
    control: "settings-access",
  },
  {
    id: "share-links",
    area: "Conversations",
    title: "Let someone read an agent's work",
    text: "Under Settings → Access → Share links, create a link to one agent. Anyone who opens it can read that agent and its subagents, including Explorer and Changes, without your password. Tick Visitors can send messages to let them message those agents too. Choose when it expires, and revoke it there.",
    control: "settings-access",
  },
  {
    id: "choose-environment",
    area: "Conversations",
    title: "Run agents on another computer",
    text: "Run ./recurse serve on the other computer. With the Environments plugin on, go to Settings → Agents → Environments → Add an environment. Enter a label, the address and the token. Under New agent, choose Environment before sending your first message.",
    ask: {
      where: "new",
      request: "Walk me through adding my other computer as an environment.",
    },
    control: "settings-agents",
  },
  {
    id: "agent-computer",
    area: "Conversations",
    title: "Give an agent its own computer",
    text: "If Settings → Agents → Environments lists a launcher, ask an agent to use it for a new subagent. Check the computer’s status there. Stop shuts it down and discards files you haven’t saved elsewhere.",
    ask: {
      where: "new",
      request:
        "Use an available launcher to start a subagent on its own computer and have it run this project’s tests.",
    },
    control: "settings-agents",
  },
  {
    id: "keyboard",
    area: "Keyboard and phone",
    title: "Keyboard first",
    text: "Press i to write a message or Escape to leave the message box. G jumps to the latest message, v toggles response details, and o finds panes and items such as Artifacts. Press H to show or hide the agent list, g a to return to the last agent you had open, or t twice to start a new agent. See Keyboard shortcuts at the bottom of the sidebar for the full list.",
    device: "desktop",
    control: "shortcuts",
  },
  {
    id: "phone",
    area: "Keyboard and phone",
    title: "On your phone",
    text: "A few gestures make the phone quicker: hold a row to see its actions, swipe left in the default Inbox to reveal Delete, and scroll the conversation to tuck the keyboard away. Add it to your home screen and it opens like any other app.",
    device: "phone",
  },
  {
    id: "phone-navigation",
    area: "Keyboard and phone",
    title: "Find agents and panes on your phone",
    text: "Tap the Back to agents arrow at the top left of Chat to open the agent list. Tap More actions at the top right to find Files, Explorer, Artifacts and other panes.",
    device: "phone",
  },
  {
    id: "phone-files",
    area: "Keyboard and phone",
    title: "Return to the file list",
    text: "Open a file in Files. Use Previous file and Next file to browse in list order. Back returns to the list, and Forward reopens the file you were viewing.",
    device: "phone",
  },
  {
    id: "make-it-yours",
    area: "Settings",
    title: "Make it yours",
    text: "Ask an agent to switch the theme, or to give the app your own name and icon (send it the picture). You can also change these in Settings → Appearance.",
    ask: { where: "new", request: "Switch to a light theme." },
    control: "settings-appearance",
  },
  {
    id: "subscription-usage",
    area: "Settings",
    title: "Check how much of your subscription is left",
    text: "In Settings → Models, choose Claude for a Claude subscription or OpenAI for ChatGPT. Look below the sign-in buttons. The Usage limits plugin shows the latest figures and reset times your provider has shared.",
  },
  {
    id: "gemini-sign-in",
    area: "Settings",
    title: "Use Gemini in a conversation",
    text: "Save a Google AI Studio API key in Settings → Models → Gemini. To use Gemini, choose it for an effort level in Settings → Models → Effort levels, then pick that level for the conversation. Signing in doesn't change your existing model choices.",
  },
  {
    id: "finish-notifications",
    area: "Settings",
    title: "Know when an agent has finished",
    text: "A dot in the agent list marks a reply you haven't seen from a top-level agent or a subagent you've taken over. Open the conversation to clear the dot. Turn on browser notifications in Settings → Agents → Notifications for those replies and for questions from any agent. Select a notification to open that conversation.",
  },
  {
    id: "check-updates",
    area: "Settings",
    title: "Check for a Recurse update",
    text: "Look below the Settings categories for the installed version. If Check for updates is available, use it to check now rather than waiting. When a new version is available, choose Update now.",
  },
];

export function tipsForDevice(device: TipDevice): readonly Tip[] {
  return TIPS.filter(
    (tip) => tip.device === undefined || tip.device === device,
  );
}
