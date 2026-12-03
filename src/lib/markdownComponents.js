import MarkdownImage from "../components/MarkdownImage/MarkdownImage";

// Pass to ReactMarkdown's `components` prop wherever user-authored markdown
// (stage stories, trip descriptions) might embed images, so image loads go
// through MarkdownImage's shared concurrency/retry handling.
export const markdownComponents = { img: MarkdownImage };
