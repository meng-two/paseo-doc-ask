import { topHref } from "./frame";

// Frames of other sites (ads, embeds) get nothing; esbuild bundles the import and runs it lazily.
if (topHref() !== null) void import("./index");
