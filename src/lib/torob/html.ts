import { parse, type DefaultTreeAdapterMap } from "parse5";

type Node = DefaultTreeAdapterMap["node"];

export function inspectProductHtml(html: string, expected: Record<string, string>) {
  const document = parse(html, { scriptingEnabled: false });
  const meta: Record<string, string[]> = {};
  const outsideHead: string[] = [];
  let canonical: string | undefined;
  const structuredProducts: Record<string, unknown>[] = [];
  const visit = (node: Node, inHead = false) => {
    const inside = inHead || ("tagName" in node && node.tagName === "head");
    if ("attrs" in node) {
      const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
      if (node.tagName === "meta") {
        const key = attrs.name || attrs.property;
        if (Object.hasOwn(expected, key)) {
          if (inside) (meta[key] ??= []).push(attrs.content ?? "");
          else outsideHead.push(key);
        }
      }
      if (node.tagName === "link" && inside && attrs.rel === "canonical") canonical = attrs.href;
      if (node.tagName === "script" && attrs.type === "application/ld+json") {
        try {
          const data = JSON.parse(node.childNodes.map((child) => "value" in child ? child.value : "").join(""));
          if (data?.["@type"] === "Product") structuredProducts.push(data);
        } catch {}
      }
    }
    if ("childNodes" in node) for (const child of node.childNodes) visit(child, inside);
  };
  visit(document);
  return {
    meta, canonical, structuredProducts,
    mismatches: Object.entries(expected).filter(([key, value]) => meta[key]?.length !== 1 || meta[key]?.[0] !== value || outsideHead.includes(key)).map(([key]) => key),
  };
}
