import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import type { Browser, Route } from "playwright";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runBrowserTests, screenshot, type BrowserTest } from "./harness";
import {
  commentsOnServer,
  dispatchArtifactSelection,
  docPage,
  mapBox,
  mapFile,
  postArtifactComment,
  publishedDoc,
  seedComment,
} from "./artifact_support";
import { answerDialog, expectHitCorners } from "./page_checks";

async function stalledSubmit(
  browser: Browser,
  base: string,
  data: string,
  title: string,
) {
  const doc = await publishedDoc(
    data,
    title,
    `# ${title}\n\n![Map](map.svg)`,
    mapFile,
  );
  await seedComment(doc, {
    quote: "Map",
    text: "Darker",
    status: "draft",
    box: mapBox,
  });
  const { context, page, pane, open, errors } = await docPage(
    browser,
    base,
    doc,
  );
  const delivered: string[] = [];
  context.on("request", (request) => {
    if (request.url().endsWith(`/api/conversations/${doc.owner}/deliver`))
      delivered.push(String(request.postDataJSON().content));
  });
  await page.clock.install();
  await page.addInitScript(`{
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (body) {
      window.lastUpload = this.upload;
      return send.call(this, body);
    };
  }`);
  const uploads: Route[] = [];
  await context.route(
    (url) => url.pathname === "/api/attachments",
    (route) => {
      uploads.push(route);
    },
  );
  await open();
  await pane.locator("mark.report-cbox[data-thread]").waitFor();
  await pane.getByRole("button", { name: "Submit (1)" }).click();
  await browserExpect.poll(() => uploads.length).toBe(1);
  const skip = pane.getByRole("button", { name: "Submit without images" });
  return { context, page, pane, doc, delivered, errors, uploads, skip };
}

export const tests: BrowserTest[] = [
  // Regression: #4553 Next started at the top after resolving a middle comment.
  async function test_continue_after_resolve(browser, base, data) {
    for (const width of [1280, 412]) {
      const gap = "\n\nMore details.\n\n".repeat(40);
      const doc = await publishedDoc(
        data,
        `Review ${width}`,
        `First.${gap}Before.\n\nMiddle.\n\nAfter.${gap}Last.`,
      );
      for (const quote of ["First.", "Before.", "Middle.", "After.", "Last."])
        await seedComment(doc, { quote, text: `Check ${quote}` });
      const { context, page, pane, open, errors } = await docPage(
        browser,
        base,
        doc,
        width,
      );
      await open();
      const press = async (name: string) => {
        const button = pane.getByRole("button", { name, exact: true });
        if (width === 412) await button.tap();
        else await button.click();
      };
      const active = pane.locator('.comment-thread[aria-current="true"]');
      if (width === 1280) {
        await page
          .getByRole("button", { name: "Close Chat", exact: true })
          .click();
      } else {
        for (const note of ["First.", "Before.", "Middle."]) {
          await press("Next comment");
          await browserExpect(active).toContainText(`Check ${note}`);
        }
      }
      await press("Resolve comment on “Middle.”");
      await pane.getByText("Resolved “Middle.”").waitFor();
      await press("Next comment");
      await browserExpect(active).toContainText("Check After.");
      await press("Previous comment");
      await browserExpect(active).toContainText("Check Before.");
      expect(errors).toEqual([]);
      await context.close();
    }
  },
  // Regression: #4465 Reply and Submit did nothing while a new version of the Doc was loading.
  async function test_artifact_comments_while_new_version_loads(
    browser,
    base,
    data,
  ) {
    const doc = await publishedDoc(
      data,
      "New version",
      "# New version\n\nAlpha anchor.\n\nBeta anchor.",
    );
    for (const [quote, status] of [
      ["Alpha anchor.", undefined],
      ["Beta anchor.", "draft"],
    ] as const)
      await seedComment(doc, {
        quote,
        text: `On ${quote}`,
        ...(status ? { status } : {}),
      });
    const { context, page, pane, openWide, delivered, errors } = await docPage(
      browser,
      base,
      doc,
    );
    const loading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(
      (url) =>
        url.pathname === `/api/artifacts/${doc.id}/file` &&
        url.searchParams.get("version") !== doc.version,
      async (route) => {
        loading.resolve();
        await release.promise;
        await route.continue();
      },
    );
    await openWide();
    const alpha = pane.locator(".comment-thread", { hasText: "Alpha anchor." });
    await alpha.getByRole("button", { name: /^Reply to/ }).click();
    await alpha.getByLabel("Your reply").fill("Reply while loading");
    await doc.publish(
      "# New version\n\nAdded line.\n\nAlpha anchor.\n\nBeta anchor.",
    );
    await loading.promise;
    await alpha.getByRole("button", { name: "Reply", exact: true }).click();
    await browserExpect(
      alpha.locator(".comment-entry", { hasText: "Reply while loading" }),
    ).toContainText("Not sent yet");
    await pane.getByRole("button", { name: "Submit (2)" }).click();
    await browserExpect.poll(() => delivered.length).toBe(1);
    expect(delivered[0]).toContain("On Beta anchor.");
    expect(delivered[0]).toContain("Reply while loading");
    release.resolve();
    await pane.getByText("Added line.").waitFor();
    await browserExpect(alpha).toContainText("Reply while loading");
    expect(errors).toEqual([]);
    await context.close();
  },
  // Regression: #4465 after a Doc's server was updated to keep unsent comments, commenting was refused until a reload.
  async function test_artifact_comment_after_server_update(
    browser,
    base,
    data,
  ) {
    const doc = await publishedDoc(
      data,
      "Updated server",
      "# Updated server\n\nAlpha anchor.",
    );
    const { context, page, pane, open, errors } = await docPage(
      browser,
      base,
      doc,
    );
    const comments = (url: URL) =>
      url.pathname === `/api/artifacts/${doc.id}/comments`;
    await page.route(comments, (route) =>
      route.fulfill({ json: { comments: [] } }),
    );
    await open();
    await pane.getByRole("button", { name: "Edit", exact: true }).waitFor();
    for (let check = 0; check < 2; check++)
      await (
        await page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === "/api/artifacts/revision",
        )
      ).finished();
    await postArtifactComment(page, "mouse", "Alpha anchor.", "Keep this");
    const popover = page.locator(".report-comment-popover:not([hidden])");
    await popover
      .getByText("This Doc’s server can’t keep unsent comments.")
      .waitFor();
    await page.unroute(comments);
    const submit = popover.locator(".report-comment-popover-submit");
    await browserExpect
      .poll(async () => {
        if (await submit.isVisible()) await submit.click();
        return popover.count();
      })
      .toBe(0);
    await browserExpect
      .poll(() => commentsOnServer(doc))
      .toEqual(["draft Keep this"]);
    expect(errors).toEqual([]);
    await context.close();
  },
  // Regression: #4465 a Doc's comments could not be sent without images when their upload kept failing.
  async function test_artifact_submit_without_images(browser, base, data) {
    const doc = await publishedDoc(
      data,
      "Failing upload",
      "# Failing upload\n\n![Map](map.svg)\n\nAlpha anchor.",
      mapFile,
    );
    await seedComment(doc, {
      quote: "Alpha anchor.",
      text: "Say more",
      status: "draft",
    });
    const { context, page, pane, open, delivered, errors } = await docPage(
      browser,
      base,
      doc,
      412,
    );
    await page.route(
      (url) =>
        url.pathname === `/api/conversations/${doc.owner}/attachment-crops`,
      (route) => route.abort(),
    );
    await open();
    await pane.locator('.report-doc img[alt="Map"]:not([hidden])').waitFor();
    const deliver = `**/api/conversations/${doc.owner}/deliver`;
    await page.route(deliver, (route) => route.abort());
    const submit = pane.getByRole("button", { name: "Submit (1)" });
    await submit.tap();
    await browserExpect
      .poll(() => commentsOnServer(doc))
      .toEqual(["sent Say more"]);
    await seedComment(doc, {
      quote: "Map",
      text: "Darker",
      status: "draft",
      box: mapBox,
    });
    await pane.locator("mark.report-cbox[data-thread]").waitFor();
    await submit.tap();
    const failure = pane
      .locator(".comment-bar")
      .getByRole("alert")
      .filter({ hasText: "Couldn’t send your comments to the agent." });
    await failure.waitFor();
    const skip = failure.getByRole("button", { name: "Submit without images" });
    await browserExpect(skip).toHaveCount(0);
    await page.unroute(deliver);
    await failure.getByRole("button", { name: "Retry" }).tap();
    await browserExpect.poll(() => delivered.length).toBe(1);
    expect(delivered[0]).toContain("Say more");
    await skip.waitFor();
    await screenshot(page, "artifact-submit-without-images-412");
    await expectHitCorners(skip);
    await skip.tap();
    await failure.waitFor({ state: "detached" });
    await browserExpect.poll(() => delivered.length).toBe(2);
    expect(delivered[1]).toContain("Darker");
    expect(delivered[1]).not.toContain("/attachments/");
    expect(errors).toEqual([]);
    await context.close();
  },
  // Regression: #4466 a Doc's comments stayed on "Sending" when an image upload stopped moving.
  async function test_artifact_submit_stalled_image(browser, base, data) {
    const { context, page, pane, delivered, errors, uploads, skip } =
      await stalledSubmit(browser, base, data, "Stalled upload");
    const message = page.locator("[data-comment-send]");
    await page.clock.fastForward(100_000);
    await page.evaluate(
      "window.lastUpload.dispatchEvent(new ProgressEvent('progress'))",
    );
    await page.clock.fastForward(100_000);
    await browserExpect(message.getByRole("status")).toContainText("Sending");
    await page.route(
      (url) => url.pathname.endsWith("/attachment-crops"),
      (route) => route.abort(),
    );
    const other = await context.newPage();
    await other.goto(page.url());
    await other.locator("[data-comment-send]").waitFor();
    await page.clock.fastForward(20_000);
    await skip.waitFor();
    await browserExpect.poll(() => uploads.length).toBe(2);
    expect(uploads[1]!.request().frame().page()).toBe(other);
    await pane
      .locator(".comment-bar")
      .getByRole("button", { name: "Retry" })
      .click();
    await message
      .getByRole("button", { name: "Send without images" })
      .waitFor();
    await skip.click();
    await message.waitFor({ state: "detached" });
    await other.locator("[data-comment-send]").waitFor({ state: "detached" });
    expect(uploads).toHaveLength(2);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("Darker");
    expect(delivered[0]).not.toContain("/attachments/");
    expect(errors).toEqual([]);
    await context.close();
  },
  // Regression: #4466 after a stalled image upload, comments waited for a click.
  async function test_artifact_submit_retries_stalled_image(
    browser,
    base,
    data,
  ) {
    const { context, page, delivered, errors, uploads, skip } =
      await stalledSubmit(browser, base, data, "Retried upload");
    await page.clock.fastForward(120_000);
    await browserExpect.poll(() => uploads.length).toBe(2);
    await browserExpect(skip).toBeVisible();
    await uploads[1]!.continue();
    await page.locator("[data-comment-send]").waitFor({ state: "detached" });
    await browserExpect(skip).toHaveCount(0);
    expect(uploads).toHaveLength(2);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("/attachments/");
    expect(errors).toEqual([]);
    await context.close();
  },
  // Regression: #4483 comments with an image stayed on "Sending" until a reload when the request before the upload got no answer.
  async function test_artifact_submit_continues_after_an_unanswered_read(
    browser,
    base,
    data,
  ) {
    const { context, page, pane, delivered, errors, uploads } =
      await stalledSubmit(browser, base, data, "Unanswered read");
    const held: Route[] = [];
    await page.route(
      (url) => url.pathname.endsWith("/attachment-crops"),
      (route) => (held.length ? route.continue() : void held.push(route)),
    );
    await uploads[0]!.abort();
    await browserExpect
      .poll(async () => {
        await page.clock.runFor(1_000);
        return held.length;
      })
      .toBe(1);
    await browserExpect(pane.locator(".comment-bar")).toContainText("Sending");
    await page.clock.runFor(60_000);
    await browserExpect.poll(() => uploads.length).toBe(2);
    await uploads[1]!.continue();
    await page.locator("[data-comment-send]").waitFor({ state: "detached" });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("/attachments/");
    expect(errors).toEqual([]);
    await context.close();
  },
  // Regression: #4466 a confirmed Discard was ignored when this tab or another one was uploading again.
  async function test_artifact_discard_stalled_image(browser, base, data) {
    for (const uploader of ["this tab", "another tab"]) {
      const { context, page, doc, delivered, errors, uploads } =
        await stalledSubmit(browser, base, data, `Discard, ${uploader}`);
      if (uploader === "another tab")
        await page.route(
          (url) => url.pathname.endsWith("/attachment-crops"),
          (route) => route.abort(),
        );
      await page.clock.fastForward(120_000);
      const message = page.locator("[data-comment-send]");
      await message.getByRole("button", { name: "Discard" }).click();
      await page.locator("dialog.confirm-dialog").waitFor();
      const other = uploader === "another tab" ? await context.newPage() : page;
      if (other !== page) await other.goto(page.url());
      await browserExpect.poll(() => uploads.length).toBe(2);
      expect(uploads[1]!.request().frame().page()).toBe(other);
      await answerDialog(page, "Discard");
      await uploads[1]!.continue().catch(() => {});
      await message.waitFor({ state: "detached" });
      await other.locator("[data-comment-send]").waitFor({ state: "detached" });
      expect(uploads).toHaveLength(2);
      expect(delivered).toEqual([]);
      expect(await commentsOnServer(doc)).toEqual(["sent Darker"]);
      expect(errors).toEqual([]);
      await context.close();
    }
  },
  // Regression: #4465 a second click on Discard while the server was being asked opened the question twice.
  async function test_artifact_discard_asks_once(browser, base, data) {
    const doc = await publishedDoc(
      data,
      "Discard once",
      "# Discard once\n\nAlpha anchor.",
    );
    await seedComment(doc, {
      quote: "Alpha anchor.",
      text: "Drop this",
      status: "draft",
    });
    const { context, page, pane, open, errors } = await docPage(
      browser,
      base,
      doc,
    );
    await page.route(
      (url) => url.pathname === `/api/artifacts/${doc.id}/comments/send`,
      (route) => route.abort(),
    );
    await open();
    await pane.getByRole("button", { name: "Submit (1)" }).click();
    const discard = page
      .locator("[data-comment-send]")
      .getByRole("button", { name: "Discard" });
    await discard.waitFor();
    const asked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const answers: Promise<unknown>[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.endsWith("/comments"))
        answers.push(
          request
            .response()
            .then((response) => response?.finished())
            .catch(() => {}),
        );
    });
    await page.route(
      (url) => url.pathname === `/api/artifacts/${doc.id}/comments`,
      async (route) => {
        asked.resolve();
        await release.promise;
        await route.continue();
      },
    );
    const frames = () =>
      page.evaluate(
        "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
      );
    await discard.click();
    await asked.promise;
    await discard.click();
    await frames();
    release.resolve();
    const dialogs = page.locator("dialog.confirm-dialog");
    await dialogs.first().waitFor();
    await Promise.all(answers);
    await frames();
    await browserExpect(dialogs).toHaveCount(1);
    await answerDialog(page, "Discard");
    await discard.waitFor({ state: "detached" });
    await browserExpect(dialogs).toHaveCount(0);
    expect(await commentsOnServer(doc)).toEqual(["draft Drop this"]);
    expect(errors).toEqual([]);
    await context.close();
  },
  // Regression: #4526 a late comment source lost drafts and a retired send could drop its replacement's batch.
  async function test_replaced_comment_store(browser, base, data) {
    const doc = await publishedDoc(data, "Same id", "# Ordinary document");
    const notes = await publishedDoc(
      data,
      "Second store",
      "# Comments on the map",
    );
    await seedComment(doc, {
      quote: "Ordinary document",
      text: "Other store",
      status: "draft",
    });
    const folder = join(data, "data", "plugins", "maps");
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, "plugin.json"),
      JSON.stringify({ name: "maps" }),
    );
    await writeFile(
      join(folder, "web.ts"),
      `
      import {comments,threads} from "recurse/comments";
      export default (page:any) => {
        const agent="${doc.owner}",id="${doc.id}";
        const box=document.createElement("aside");
        box.id="map-notes";
        box.style.cssText="position:fixed;top:80px;left:8px;width:340px;min-height:240px;z-index:10;background:white";
        box.innerHTML='<div class="report-doc">Comments on the map</div><div class="report-comments"></div><div class="report-bar"></div>';
        document.body.append(box);
        let viewer:AbortController;
        function mount(store?:string,version:string|null=null) {
          viewer?.abort();
          box.querySelector(".report-doc")!.textContent=version?"A new edition":"Comments on the map";
          viewer=new AbortController();
          const signal=AbortSignal.any([page.signal,viewer.signal]);
          comments(box,{store,signal,view:()=>({agent,id,document:{title:"Map",id,version}})}).draw();
        }
        mount("maps");
        const api=async (key:string,body?:any,send=false)=>{
          if(key!==id)throw Error("Wrong map");
          const url=new URL("/api/artifacts/${notes.id}/comments"+(send?"/send":"")+"?agent="+agent+"&reader=operator",location.href);
          const answer=await page.fetch(url,body?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}:{});
          return answer.ok?answer.json():answer.status;
        };
        let current:AbortController;
        const button=(label:string,run:()=>void)=>{
          const b=document.createElement("button");b.textContent=label;b.onclick=run;box.prepend(b);
        };
        function register(wait:boolean){
          current=new AbortController();
          threads({name:"maps",signal:AbortSignal.any([page.signal,current.signal]),heading:()=>"Map notes:",holder:()=>"maps-owner",recipient:()=>agent,
            recipientDeleted:async()=>false,redirected:()=>{},
            async list(_,key){
              const result=await api(key);
              for(const item of result.comments) item.id='map:"'+item.id;
              return result;
            },
            create:(owner,key,body)=>owner==="maps-owner"?api(key,{...body,version:"${notes.version}"}):Promise.resolve(400),
            change:async()=>400,delete:async()=>400,
            async send(_,key,batch,comments){
              if(wait){box.append("Waiting for map");return new Promise(()=>{});}
              const sent=await api(key,{batch,comments:comments.map(c=>({...c,id:c.id.slice(5)}))},true);
              return sent.comments.map(c=>({...c,id:'map:"'+c.id}));
            }
          });
        }
        button("Local map",()=>mount());
        button("Map threads",()=>mount("maps","second"));
        button("Connect map",()=>register(true));
        button("Stop map",()=>current.abort());
        button("Reconnect map",()=>register(false));
        page.signal.addEventListener("abort",()=>box.remove());
      };`,
    );
    const change = async (action: string) =>
      fetch(base + "api/settings/plugins/own", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: new URL(base).origin,
        },
        body: JSON.stringify({ name: "maps", action }),
      });
    const { context, page, pane, open, errors, delivered } = await docPage(
      browser,
      base,
      doc,
    );
    try {
      const enabled = await change("on");
      expect(await enabled.text()).not.toContain("error:");
      expect(enabled.ok).toBe(true);
      await open();
      const map = page.locator("#map-notes");
      await pane.getByRole("button", { name: "Submit (1)" }).waitFor();
      await dispatchArtifactSelection(
        page,
        "mouse",
        "Comments on the map",
        map.locator(".report-doc"),
      );
      const editor = page.locator(".report-comment-popover:not([hidden])");
      await editor.locator("textarea").fill("Move the label");
      const save = editor.locator(".report-comment-popover-submit");
      await save.click();
      await browserExpect(editor).toContainText("comment source is off");
      await browserExpect(editor.locator("textarea")).toHaveValue(
        "Move the label",
      );
      const local = map.getByText("Local map");
      await local.dispatchEvent("click");
      await browserExpect(editor).toHaveCount(0);
      await browserExpect(map).not.toContainText("Move the label");
      await page.reload();
      await map.getByText("Map threads").click();
      await map.getByRole("button", { name: "Next comment" }).click();
      const draft = map.locator(".comment-thread");
      await browserExpect(draft).toContainText("Move the label");
      await browserExpect(draft).toContainText("Not sent yet");
      await browserExpect(draft).toContainText("no longer in this version");
      const connect = map.getByText("Connect map", { exact: true });
      await connect.click();
      await browserExpect
        .poll(() => commentsOnServer(notes))
        .toEqual(["draft Move the label"]);
      await page.reload();
      await connect.click();
      await map.getByRole("button", { name: "Submit (1)" }).click();
      await map.getByText("Waiting for map").waitFor();
      await map.getByText("Stop map").click();
      await browserExpect(page.locator("[data-comment-send]")).toContainText(
        "comment source is off",
      );
      await page.reload();
      await browserExpect(page.locator("[data-comment-send]")).toContainText(
        "comment source is off",
      );
      await connect.click();
      await map.getByText("Waiting for map").waitFor();
      await map.getByText("Reconnect map").click();
      await browserExpect.poll(() => delivered.length).toBe(1);
      expect(delivered[0]).toContain("Map notes:");
      expect(delivered[0]).toContain('comment map:"');
      expect(delivered[0]).toContain("Move the label");
      expect(await commentsOnServer(doc)).toEqual(["draft Other store"]);
      expect(await commentsOnServer(notes)).toEqual(["sent Move the label"]);
      await local.click();
      await dispatchArtifactSelection(
        page,
        "mouse",
        "Comments on the map",
        map.locator(".report-doc"),
      );
      await editor.locator("textarea").fill("Note without a version");
      await save.click();
      await browserExpect(map).not.toContainText(
        "Original version unavailable",
      );
      await map.getByRole("button", { name: "Submit comments" }).click();
      await browserExpect
        .poll(() => delivered.at(-1))
        .toContain("Note without a version");
      expect(errors).toEqual([]);
    } finally {
      await context.close();
      await change("off");
    }
  },
];

if (import.meta.main)
  await runBrowserTests([["artifact-comment-recovery", tests]]);
