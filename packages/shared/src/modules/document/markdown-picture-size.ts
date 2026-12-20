import type MarkdownIt from 'markdown-it';

type Env = {pictureSizes?: boolean} | undefined;
const sized = /\(\s*<?([^()\s<>]+)>?\s+=\d*(?:%|x\d*)?\s*\)/y;
// The size some trackers read after a picture. https://docs.gitlab.com/user/markdown/#change-image-or-video-dimensions
export const trailingSize = /^\{(?:[ \t]*(?:width|height)=["']?\d{1,5}(?:\.\d{1,3})?(?:px|%)?["']?,?)+[ \t]*\}/u;

// Azure DevOps allows a size after the address, which other Markdown takes for plain text: ![photo](address =400x)
// https://learn.microsoft.com/en-us/azure/devops/project/wiki/markdown-guidance#images
export function readPictureSizes(parser: MarkdownIt) {
  parser.inline.ruler.before('image', 'sized_image', (state, silent) => {
    if (!(state.env as Env)?.pictureSizes || !state.src.startsWith('![', state.pos)) return false;
    const end = state.md.helpers.parseLinkLabel(state, state.pos + 1, false);
    if (end < 0) return false;
    sized.lastIndex = end + 1;
    const address = sized.exec(state.src)?.[1];
    if (!address) return false;
    if (!silent) {
      const token = state.push('image', 'img', 0);
      token.content = state.src.slice(state.pos + 2, end);
      token.attrs = [['src', address], ['alt', '']];
      token.children = [];
      state.md.inline.parse(token.content, state.md, state.env, token.children);
    }
    state.pos = sized.lastIndex;
    return true;
  });
}
