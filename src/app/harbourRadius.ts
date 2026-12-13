// A harbour badge's half-size on the flat map (shared by app/mapFit.ts and ui/flatArt.tsx so
// the session chunk never pulls in the SVG flat-art bundle on startup).

export const harbourRadius = (k: number) => Math.max(Math.min(16, k * 0.5), k * 0.27);
