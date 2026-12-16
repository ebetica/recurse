// Markdown serializer from prosemirror-markdown 1.14.1, src/to_markdown.ts (MIT).
/*!
Copyright (C) 2015-2017 by Marijn Haverbeke <marijn@haverbeke.berlin> and others

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
*/
import { Node, Mark } from "prosemirror-model";

type MarkSerializerSpec = {
  open:
    | string
    | ((
        state: MarkdownSerializerState,
        mark: Mark,
        parent: Node,
        index: number,
      ) => string);

  close:
    | string
    | ((
        state: MarkdownSerializerState,
        mark: Mark,
        parent: Node,
        index: number,
      ) => string);

  mixable?: boolean;

  expelEnclosingWhitespace?: boolean;

  escape?: boolean;
};

const blankMark: MarkSerializerSpec = { open: "", close: "", mixable: true };

export class MarkdownSerializer {
  constructor(
    readonly nodes: {
      [node: string]: (
        state: MarkdownSerializerState,
        node: Node,
        parent: Node,
        index: number,
      ) => void;
    },

    readonly marks: { [mark: string]: MarkSerializerSpec },
    readonly options: {
      escapeExtraCharacters?: RegExp;

      hardBreakNodeName?: string;

      strict?: boolean;
    } = {},
  ) {}

  serialize(
    content: Node,
    options: {
      tightLists?: boolean;
    } = {},
  ) {
    options = Object.assign({}, this.options, options);
    let state = new MarkdownSerializerState(this.nodes, this.marks, options);
    state.renderContent(content);
    return state.out;
  }
}

export const defaultMarkdownSerializer = new MarkdownSerializer(
  {
    blockquote(state, node) {
      state.wrapBlock("> ", null, node, () => state.renderContent(node));
    },
    code_block(state, node) {
      const backticks = node.textContent.match(/`{3,}/gm);
      const fence = backticks ? backticks.sort().slice(-1)[0] + "`" : "```";

      state.write(fence + (node.attrs.params || "") + "\n");
      state.text(node.textContent, false);

      state.write("\n");
      state.write(fence);
      state.closeBlock(node);
    },
    heading(state, node) {
      state.write(state.repeat("#", node.attrs.level) + " ");
      state.renderInline(node, false);
      state.closeBlock(node);
    },
    horizontal_rule(state, node) {
      state.write(node.attrs.markup || "---");
      state.closeBlock(node);
    },
    bullet_list(state, node) {
      state.renderList(node, "  ", () => (node.attrs.bullet || "*") + " ");
    },
    ordered_list(state, node) {
      let start = node.attrs.order ?? 1;
      let maxW = String(start + node.childCount - 1).length;
      let space = state.repeat(" ", maxW + 2);
      state.renderList(node, space, (i) => {
        let nStr = String(start + i);
        return state.repeat(" ", maxW - nStr.length) + nStr + ". ";
      });
    },
    list_item(state, node) {
      state.renderContent(node);
    },
    paragraph(state, node) {
      state.renderInline(node);
      state.closeBlock(node);
    },

    image(state, node) {
      state.write(
        "![" +
          state.esc(node.attrs.alt || "") +
          "](" +
          node.attrs.src.replace(/[()]/g, "\\$&") +
          (node.attrs.title
            ? ' "' + node.attrs.title.replace(/"/g, '\\"') + '"'
            : "") +
          ")",
      );
    },
    hard_break(state, node, parent, index) {
      for (let i = index + 1; i < parent.childCount; i++)
        if (parent.child(i).type != node.type) {
          state.write("\\\n");
          return;
        }
    },
    text(state, node) {
      state.text(node.text!, !state.inAutolink);
    },
  },
  {
    em: {
      open: "*",
      close: "*",
      mixable: true,
      expelEnclosingWhitespace: true,
    },
    strong: {
      open: "**",
      close: "**",
      mixable: true,
      expelEnclosingWhitespace: true,
    },
    link: {
      open(state, mark, parent, index) {
        state.inAutolink = isPlainURL(mark, parent, index);
        return state.inAutolink ? "<" : "[";
      },
      close(state, mark, _parent, _index) {
        let { inAutolink } = state;
        state.inAutolink = undefined;
        return inAutolink
          ? ">"
          : "](" +
              mark.attrs.href.replace(/[()"]/g, "\\$&") +
              (mark.attrs.title
                ? ` "${mark.attrs.title.replace(/"/g, '\\"')}"`
                : "") +
              ")";
      },
      mixable: true,
    },
    code: {
      open(_state, _mark, parent, index) {
        return backticksFor(parent.child(index), -1);
      },
      close(_state, _mark, parent, index) {
        return backticksFor(parent.child(index - 1), 1);
      },
      escape: false,
    },
  },
);

function backticksFor(node: Node, side: number) {
  let ticks = /`+/g,
    m: RegExpExecArray | null,
    len = 0;
  if (node.isText)
    while ((m = ticks.exec(node.text!))) len = Math.max(len, m[0].length);
  let result = len > 0 && side > 0 ? " `" : "`";
  for (let i = 0; i < len; i++) result += "`";
  if (len > 0 && side < 0) result += " ";
  return result;
}

function intrawordLink(link: Mark, parent: Node, index: number) {
  let end = index + 1;
  while (end < parent.childCount && link.isInSet(parent.child(end).marks))
    end++;
  const before = parent.maybeChild(index - 1)?.text?.at(-1);
  const after = parent.maybeChild(end)?.text?.[0];
  return [before, after].some(
    (ch) => ch && !/\s/.test(ch) && !Punctuation.test(ch),
  );
}

function isPlainURL(link: Mark, parent: Node, index: number) {
  if (link.attrs.title || !/^\w+:/.test(link.attrs.href)) return false;
  let content = parent.child(index);
  if (
    !content.isText ||
    content.text != link.attrs.href ||
    content.marks[content.marks.length - 1] != link ||
    (content.marks.length > 1 && intrawordLink(link, parent, index))
  )
    return false;
  return (
    index == parent.childCount - 1 ||
    !link.isInSet(parent.child(index + 1).marks)
  );
}

class Markup {
  constructor(
    public from: number,
    public to: number,
    readonly open: boolean,
    readonly expel: boolean,
  ) {}
}

class MarkdownSerializerState {
  delim: string = "";

  out: string = "";

  inlineContext: { text: string; markup: Markup[]; start: boolean } | null =
    null;

  startOfLine = true;

  closed: Node | null = null;

  inAutolink: boolean | undefined = undefined;

  inTightList: boolean = false;

  constructor(
    readonly nodes: {
      [node: string]: (
        state: MarkdownSerializerState,
        node: Node,
        parent: Node,
        index: number,
      ) => void;
    },

    readonly marks: { [mark: string]: MarkSerializerSpec },

    readonly options: {
      tightLists?: boolean;
      escapeExtraCharacters?: RegExp;
      hardBreakNodeName?: string;
      strict?: boolean;
    },
  ) {
    if (typeof this.options.tightLists == "undefined")
      this.options.tightLists = false;
    if (typeof this.options.hardBreakNodeName == "undefined")
      this.options.hardBreakNodeName = "hard_break";
  }

  flushClose(size: number = 2) {
    if (this.closed) {
      if (!this.startOfLine) this.append("\n");
      if (size > 1) {
        let delimMin = this.delim;
        let trim = /\s+$/.exec(delimMin);
        if (trim)
          delimMin = delimMin.slice(0, delimMin.length - trim[0].length);
        for (let i = 1; i < size; i++) this.append(delimMin + "\n");
      }
      this.closed = null;
    }
  }

  getMark(name: string) {
    let info = this.marks[name];
    if (!info) {
      if (this.options.strict !== false)
        throw new Error(
          `Mark type \`${name}\` not supported by Markdown renderer`,
        );
      info = blankMark;
    }
    return info;
  }

  wrapBlock(
    delim: string,
    firstDelim: string | null,
    node: Node,
    f: () => void,
  ) {
    let old = this.delim;
    this.write(firstDelim != null ? firstDelim : delim);
    this.delim += delim;
    f();
    this.delim = old;
    this.closeBlock(node);
  }

  ensureNewLine() {
    if (!this.startOfLine) this.append("\n");
  }

  append(text: string) {
    if (text) {
      let inline = this.inlineContext;
      if (inline) inline.text += text;
      else this.out += text;
      this.startOfLine = text[text.length - 1] == "\n";
    }
  }

  write(content?: string) {
    this.flushClose();
    if (this.delim && this.startOfLine) this.append(this.delim);
    if (content) this.append(content);
  }

  closeBlock(node: Node) {
    this.closed = node;
  }

  text(text: string, escape = true) {
    let inline = this.inlineContext;
    if (inline) {
      inline.text += escape
        ? this.esc(text, inline.start && !inline.text)
        : text;
    } else {
      let lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        this.write();
        this.append(escape ? this.esc(lines[i], false) : lines[i]);
        if (i != lines.length - 1) this.append("\n");
      }
    }
  }

  marker(text: string, opening: boolean, emphasis: boolean) {
    let inline = this.inlineContext!;
    inline.markup.push(
      new Markup(
        inline.text.length,
        inline.text.length + text.length,
        opening,
        emphasis,
      ),
    );
    inline.text += text;
  }

  endInline() {
    let inline = this.inlineContext!;
    this.inlineContext = null;
    this.text(processInline(inline), false);
  }

  render(node: Node, parent: Node, index: number) {
    if (this.nodes[node.type.name]) {
      this.nodes[node.type.name](this, node, parent, index);
    } else {
      if (this.options.strict !== false) {
        throw new Error(
          "Token type `" +
            node.type.name +
            "` not supported by Markdown renderer",
        );
      } else if (!node.type.isLeaf) {
        if (node.type.inlineContent) this.renderInline(node);
        else this.renderContent(node);
        if (node.isBlock) this.closeBlock(node);
      }
    }
  }

  renderContent(parent: Node) {
    parent.forEach((node, _, i) => this.render(node, parent, i));
  }

  renderInline(parent: Node, fromBlockStart = true) {
    let ownInline = !this.inlineContext;
    if (ownInline)
      this.inlineContext = { text: "", markup: [], start: fromBlockStart };

    let active: Mark[] = [];
    for (let index = 0; ; index++) {
      let node = index < parent.childCount ? parent.child(index) : null;
      let marks = node ? node.marks : [];

      if (node && node.type.name === this.options.hardBreakNodeName)
        marks = marks.filter((m) => {
          if (index + 1 == parent.childCount) return false;
          let next = parent.child(index + 1);
          return (
            m.isInSet(next.marks) && (!next.isText || /\S/.test(next.text!))
          );
        });

      let inner = marks.length ? marks[marks.length - 1] : null;
      let noEsc = inner && this.getMark(inner.type.name).escape === false;
      let len = marks.length - (noEsc ? 1 : 0);

      outer: for (let i = 0; i < len; i++) {
        let mark = marks[i];
        if (!this.getMark(mark.type.name).mixable) break;
        for (let j = 0; j < active.length; j++) {
          let other = active[j];
          if (!this.getMark(other.type.name).mixable) break;
          if (mark.eq(other)) {
            if (i > j)
              marks = marks
                .slice(0, j)
                .concat(mark)
                .concat(marks.slice(j, i))
                .concat(marks.slice(i + 1, len));
            else if (j > i)
              marks = marks
                .slice(0, i)
                .concat(marks.slice(i + 1, j))
                .concat(mark)
                .concat(marks.slice(j, len));
            continue outer;
          }
        }
      }

      // Word-adjacent link brackets prevent outer emphasis from opening or
      // closing. Put the stars inside the label instead of adding spaces.
      if (marks.length > 1) {
        const link = marks.find((mark) => mark.type.name === "link");
        if (link && !link.isInSet(active) && intrawordLink(link, parent, index))
          marks = [link, ...link.removeFromSet(marks)];
      }
      let keep = 0;
      while (
        keep < Math.min(active.length, len) &&
        marks[keep].eq(active[keep])
      )
        ++keep;

      if (node || index == parent.childCount)
        while (keep < active.length) {
          let next = active.pop()!;
          this.marker(
            this.markString(next, false, parent, index),
            false,
            !!this.getMark(next.type.name)?.expelEnclosingWhitespace,
          );
        }

      if (!node) break;

      while (active.length < len) {
        let add = marks[active.length];
        active.push(add);
        this.marker(
          this.markString(add, true, parent, index),
          true,
          !!this.getMark(add.type.name)?.expelEnclosingWhitespace,
        );
      }

      if (noEsc && node.isText)
        this.text(
          this.markString(inner!, true, parent, index) +
            node.text +
            this.markString(inner!, false, parent, index + 1),
          false,
        );
      else this.render(node, parent, index);
    }

    if (ownInline) this.endInline();
  }

  renderList(node: Node, delim: string, firstDelim: (index: number) => string) {
    if (this.closed && this.closed.type == node.type) this.flushClose(3);
    else if (this.inTightList) this.flushClose(1);

    let isTight =
      typeof node.attrs.tight != "undefined"
        ? node.attrs.tight
        : this.options.tightLists;
    let prevTight = this.inTightList;
    this.inTightList = isTight;
    node.forEach((child, _, i) => {
      if (i && isTight) this.flushClose(1);
      this.wrapBlock(delim, firstDelim(i), node, () =>
        this.render(child, node, i),
      );
    });
    this.inTightList = prevTight;
  }

  esc(str: string, startOfLine = false) {
    str = str.replace(/[`*\\~[\]_]/g, (m, i) =>
      m == "_" &&
      i > 0 &&
      i + 1 < str.length &&
      str[i - 1].match(/\w/) &&
      str[i + 1].match(/\w/)
        ? m
        : "\\" + m,
    );
    if (startOfLine)
      str = str
        .replace(/^(\+[ ]|[-*>])/, "\\$&")
        .replace(/^(\s*)(#{1,6})(\s|$)/, "$1\\$2$3")
        .replace(/^(\s*\d+)\.\s/, "$1\\. ");
    if (this.options.escapeExtraCharacters)
      str = str.replace(this.options.escapeExtraCharacters, "\\$&");
    return str;
  }

  quote(str: string) {
    let wrap =
      str.indexOf('"') == -1 ? '""' : str.indexOf("'") == -1 ? "''" : "()";
    return wrap[0] + str + wrap[1];
  }

  repeat(str: string, n: number) {
    let out = "";
    for (let i = 0; i < n; i++) out += str;
    return out;
  }

  markString(mark: Mark, open: boolean, parent: Node, index: number) {
    let info = this.getMark(mark.type.name);
    let value = open ? info.open : info.close;
    return typeof value == "string" ? value : value(this, mark, parent, index);
  }

  getEnclosingWhitespace(text: string): {
    leading?: string;
    trailing?: string;
  } {
    return {
      leading: (text.match(/^(\s+)/) || [undefined])[0],
      trailing: (text.match(/(\s+)$/) || [undefined])[0],
    };
  }
}

function patchInline(
  text: string,
  markup: Markup[],
  from: number,
  to: number,
  insert: string,
) {
  text = text.slice(0, from) + insert + text.slice(to);
  let off = insert.length - (to - from);
  for (let m of markup) {
    if (m.from >= from) m.from += off;
    if (m.to > to) m.to += off;
  }
  return text;
}

let Punctuation = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~\xA1\u2010-\u2027]/;
try {
  Punctuation = new RegExp("[\\p{S}|\\p{P}]", "u");
} catch {}

function processInline({ text, markup }: { text: string; markup: Markup[] }) {
  for (let i = 0; i < markup.length; ) {
    let { from, to, open, expel } = markup[i++];
    if (expel) {
      while (
        i < markup.length &&
        markup[i].from == to &&
        markup[i].expel &&
        markup[i].open == open
      )
        to = markup[i++].to;
      let chBefore = from ? text[from - 1] : " ";
      let chAfter = to == text.length ? " " : text[to];
      let spaceBefore = /\s/.test(chBefore),
        puncBefore = Punctuation.test(chBefore);
      let spaceAfter = /\s/.test(chAfter),
        puncAfter = Punctuation.test(chAfter);
      if (open) {
        if (spaceAfter || (puncAfter && !spaceBefore && !puncBefore)) {
          for (let j = i; j < markup.length && markup[j].from == to; j++)
            to = markup[j].to;
          let end = to;
          while (end < text.length && /\s/.test(text[end])) end++;
          if (end > to) {
            let space = text.slice(to, end);
            text = patchInline(text, markup, to, end, "");
            text = patchInline(text, markup, from, from, space);
          } else {
            text = patchInline(text, markup, from, from, " ");
          }
        }
      } else {
        if (spaceBefore || (puncBefore && !spaceAfter && !puncAfter)) {
          for (let j = i - 1; j > 0 && markup[j - 1].to == from; j--)
            from = markup[j - 1].from;
          let start = from;
          while (start > 0 && /\s/.test(text[start - 1])) start--;
          if (start < from) {
            text = patchInline(text, markup, to, to, text.slice(start, from));
            text = patchInline(text, markup, start, from, "");
          } else {
            text = patchInline(text, markup, to, to, " ");
          }
        }
      }
    } else if (open && text[from] == "[" && from && text[from - 1] == "!") {
      let backslashes = 0,
        pos = from - 1;
      while (pos > 0 && text[pos - 1] == "\\") {
        backslashes++;
        pos--;
      }
      if (backslashes % 2 == 0)
        text = patchInline(text, markup, from - 1, from - 1, "\\");
    }
  }

  for (let i = 0; i < markup.length - 1; ) {
    let before = markup[i],
      after = markup[i + 1];
    if (before.open && !after.open && before.to == after.from) {
      let start = before.from,
        end = after.to,
        startI = i - 1,
        endI = i + 1;
      for (; startI > 0 && endI < markup.length - 1; startI--, endI++) {
        before = markup[startI - 1];
        after = markup[endI];
        if (
          before.to != start ||
          !before.open ||
          after.from != end ||
          after.open
        )
          break;
        start = before.from;
        end = after.to;
      }
      i = endI;
      text = text.slice(0, start) + text.slice(end);
    } else {
      i++;
    }
  }
  return text;
}
