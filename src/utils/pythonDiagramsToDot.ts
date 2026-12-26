/**
 * Pure static parser that converts Python `diagrams` ("Diagram as Code") source
 * into styled Graphviz DOT — completely offline and without executing Python code.
 */

export interface TranspiledDiagram {
  dot: string;
  title: string | null;
  nodeCount: number;
  edgeCount: number;
  clusterCount: number;
  warnings: string[];
}

interface ParsedNode {
  varName: string;
  className: string;
  category: string; // e.g. 'azure.network', 'k8s.compute'
  label: string;
  clusterId: string | null;
}

interface ParsedCluster {
  id: string;
  label: string;
  parentId: string | null;
  depth: number;
  bgColor: string;
  borderColor: string;
}

interface ParsedEdge {
  from: string;
  to: string;
  label: string;
  color: string;
  style: string;
  dir: 'forward' | 'back' | 'both' | 'none';
  penwidth: string;
}

interface LogicalLine {
  indent: number;
  text: string;
}

const CLUSTER_PALETTE = [
  {bg: '#f1f5f9', border: '#94a3b8'},
  {bg: '#eef6ff', border: '#60a5fa'},
  {bg: '#f0fdf4', border: '#4ade80'},
  {bg: '#fefce8', border: '#eab308'},
  {bg: '#faf5ff', border: '#a78bfa'},
];

const SAFE_COLOR_REGEX = /^(?:#[0-9a-fA-F]{3,8}|[a-zA-Z]{2,24})$/;
const SAFE_STYLE_REGEX = /^(?:solid|dashed|dotted|bold|invis)$/;

function stripCommentsOutsideStrings(line: string): string {
  let inQuote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuote) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Join Python multiline expressions enclosed in (), [], or {} into single logical lines
 * while retaining the original leading indentation of each statement.
 */
function buildLogicalLines(source: string): LogicalLine[] {
  const rawLines = source.replace(/^\uFEFF/, '').split(/\r?\n/);
  const result: LogicalLine[] = [];
  let buffer = '';
  let startIndent = 0;
  let parenDepth = 0;

  const countDelims = (text: string): number => {
    let delta = 0;
    let inQuote: '"' | "'" | null = null;
    let escaped = false;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (inQuote) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === inQuote) inQuote = null;
        continue;
      }
      if (ch === '"' || ch === "'") inQuote = ch;
      else if (ch === '(' || ch === '[' || ch === '{') delta += 1;
      else if (ch === ')' || ch === ']' || ch === '}') delta -= 1;
    }
    return delta;
  };

  for (const raw of rawLines) {
    const uncommented = stripCommentsOutsideStrings(raw);
    if (!uncommented.trim()) {
      if (parenDepth === 0 && buffer.trim()) {
        result.push({indent: startIndent, text: buffer.trim()});
        buffer = '';
      }
      continue;
    }

    const leadingSpaces = uncommented.match(/^\s*/)?.[0].replace(/\t/g, '    ').length ?? 0;
    const trimmed = uncommented.trim();

    if (parenDepth === 0) {
      startIndent = leadingSpaces;
      buffer = trimmed;
    } else {
      buffer = `${buffer} ${trimmed}`;
    }

    parenDepth = Math.max(0, parenDepth + countDelims(uncommented));
    if (parenDepth === 0 && buffer.trim()) {
      result.push({indent: startIndent, text: buffer.trim()});
      buffer = '';
    }
  }

  if (buffer.trim()) {
    result.push({indent: startIndent, text: buffer.trim()});
  }
  return result;
}

function unescapePythonString(inner: string): string {
  return inner
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\r/g, '')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\\\/g, '\\');
}

function parseFirstStringArg(argsText: string): string | null {
  const match = argsText.match(/^\s*([rRfF]?)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/);
  if (!match) return null;
  const quote = match[2];
  return unescapePythonString(quote.slice(1, -1));
}

function parseKeywordString(argsText: string, key: string): string | null {
  const pattern = new RegExp(`\\b${key}\\s*=\\s*("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*')`);
  const match = argsText.match(pattern);
  if (!match) return null;
  return unescapePythonString(match[1].slice(1, -1));
}

function parseKeywordNumber(argsText: string, key: string): string | null {
  const pattern = new RegExp(`\\b${key}\\s*=\\s*([0-9]+(?:\\.[0-9]+)?)`);
  const match = argsText.match(pattern);
  return match ? match[1] : null;
}

function parseDictEntries(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const pairRegex = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[0-9.]+)/g;
  let match: RegExpExecArray | null;
  while ((match = pairRegex.exec(text)) !== null) {
    const k = unescapePythonString(match[1].slice(1, -1)).trim();
    const rawVal = match[2];
    const v =
      rawVal.startsWith('"') || rawVal.startsWith("'")
        ? unescapePythonString(rawVal.slice(1, -1))
        : rawVal;
    if (k && v) out[k] = v;
  }
  return out;
}

function escapeDotId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, '_');
}

function escapeDotLabel(raw: string): string {
  return raw
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, '\\n');
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatCategoryBadge(category: string, className: string): string {
  const provider = category.split('.')[0]?.toLowerCase() ?? '';
  if (provider === 'azure') return `AZURE · ${className}`;
  if (provider === 'aws') return `AWS · ${className}`;
  if (provider === 'gcp') return `GCP · ${className}`;
  if (provider === 'k8s') return `K8S · ${className}`;
  if (provider === 'onprem') return className;
  if (provider === 'oci') return `OCI · ${className}`;
  if (provider === 'alibabacloud') return `ALIBABA · ${className}`;
  if (provider === 'saas') return className;
  return className;
}

function getNodeVisualStyle(category: string, className: string): {
  shape: string;
  fill: string;
  border: string;
  badgeColor: string;
} {
  const lowerCat = category.toLowerCase();
  const lowerCls = className.toLowerCase();

  // Semantic shapes for instant readability
  let shape = 'box';
  if (/database|postgres|mysql|mongo|sql|redis|cache|cosmos|dynamo|storage|blob|s3|bucket|rds/.test(lowerCat + lowerCls)) {
    shape = 'cylinder';
  } else if (/firewall|defender|waf|security|shield|guard|policy|networkpolicy/.test(lowerCat + lowerCls)) {
    shape = 'octagon';
  } else if (/users?|client|browser|mobile|internet/.test(lowerCat + lowerCls)) {
    shape = 'ellipse';
  } else if (/gateway|ingress|router|loadbalancer|endpoint|lb|proxy/.test(lowerCls)) {
    shape = 'component';
  } else if (/pipeline|cicd|actions|devops|build|jenkins/.test(lowerCat + lowerCls)) {
    shape = 'tab';
  } else if (/log|monitor|analytics|metric|telemetry|audit/.test(lowerCat + lowerCls)) {
    shape = 'note';
  } else if (/identity|directory|entra|iam|rbac|role|vault|secret|key/.test(lowerCat + lowerCls)) {
    shape = 'hexagon';
  }

  // Provider/category color accents
  if (lowerCat.includes('security') || /defender|firewall|policy|rbac/.test(lowerCls)) {
    return {shape, fill: '#fef2f2', border: '#dc2626', badgeColor: '#b91c1c'};
  }
  if (lowerCat.includes('database') || /postgres|redis|sql|db|storage|cosmos/.test(lowerCls)) {
    return {shape, fill: '#eff6ff', border: '#1d4ed8', badgeColor: '#1e40af'};
  }
  if (lowerCat.includes('identity') || /entra|directory|identity|vault|key/.test(lowerCls)) {
    return {shape, fill: '#ecfdf5', border: '#059669', badgeColor: '#047857'};
  }
  if (lowerCat.includes('devops') || /pipeline|registry|container|acr|ecr/.test(lowerCls)) {
    return {shape, fill: '#f5f3ff', border: '#7c3aed', badgeColor: '#6d28d9'};
  }
  if (lowerCat.includes('monitor') || /log|monitor|analytics/.test(lowerCls)) {
    return {shape, fill: '#f8fafc', border: '#475569', badgeColor: '#334155'};
  }
  if (lowerCat.includes('k8s')) {
    return {shape, fill: '#eef2ff', border: '#326ce5', badgeColor: '#1d4ed8'};
  }
  if (lowerCat.includes('aws')) {
    return {shape, fill: '#fff7ed', border: '#ea580c', badgeColor: '#c2410c'};
  }
  if (lowerCat.includes('gcp')) {
    return {shape, fill: '#f0f9ff', border: '#0284c7', badgeColor: '#0369a1'};
  }
  if (lowerCat.includes('azure')) {
    return {shape, fill: '#f0f9ff', border: '#0078d4', badgeColor: '#0369a1'};
  }
  return {shape, fill: '#f8fafc', border: '#64748b', badgeColor: '#475569'};
}

/**
 * Split a chained edge line into alternating operands and operators (`>>`, `<<`, `-`, `--`).
 * Respects strings, parentheses, and brackets so `Edge(label="A - B")` stays intact.
 */
function splitEdgeChain(expr: string): Array<{kind: 'operand' | 'op'; value: string}> {
  const tokens: Array<{kind: 'operand' | 'op'; value: string}> = [];
  let current = '';
  let inQuote: '"' | "'" | null = null;
  let escaped = false;
  let depth = 0;

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) tokens.push({kind: 'operand', value: trimmed});
    current = '';
  };

  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (inQuote) {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      current += ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      current += ch;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
      current += ch;
      continue;
    }
    if (depth === 0) {
      const two = expr.slice(i, i + 2);
      if (two === '>>' || two === '<<' || two === '--') {
        flush();
        tokens.push({kind: 'op', value: two});
        i += 1;
        continue;
      }
      if (ch === '-') {
        const prevChar = expr[i - 1] ?? '';
        const nextChar = expr[i + 1] ?? '';
        // Only treat standalone `-` surrounded by whitespace as an undirected edge operator.
        if (/\s/.test(prevChar) && /\s/.test(nextChar)) {
          flush();
          tokens.push({kind: 'op', value: '-'});
          continue;
        }
      }
    }
    current += ch;
  }
  flush();
  return tokens;
}

function parseNodeRefs(operand: string, knownNodes: Set<string>): string[] {
  const trimmed = operand.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed
      .slice(1, -1)
      .split(',')
      .map((s) => s.trim())
      .filter((s) => knownNodes.has(s));
  }
  return knownNodes.has(trimmed) ? [trimmed] : [];
}

function parseEdgeAttrs(operand: string): {
  label: string;
  color: string;
  style: string;
  penwidth: string;
} | null {
  const match = operand.match(/^Edge\s*\(([\s\S]*)\)$/);
  if (!match) return null;
  const args = match[1];
  const label = parseKeywordString(args, 'label') ?? parseFirstStringArg(args) ?? '';
  const rawColor = parseKeywordString(args, 'color') ?? '#475569';
  const color = SAFE_COLOR_REGEX.test(rawColor) ? rawColor : '#475569';
  const rawStyle = parseKeywordString(args, 'style') ?? '';
  const style = SAFE_STYLE_REGEX.test(rawStyle) ? rawStyle : '';
  const penwidth = parseKeywordNumber(args, 'penwidth') ?? '1.4';
  return {label, color, style, penwidth};
}

interface ParsedDiagramModel {
  diagramTitle: string | null;
  direction: 'LR' | 'TB' | 'RL' | 'BT';
  graphAttrs: Record<string, string>;
  nodes: Map<string, ParsedNode>;
  clusters: ParsedCluster[];
  edges: ParsedEdge[];
}

export interface ProgressiveDiagramStage {
  title: string;
  focusDot: string;
  buildDot: string;
}

export interface ProgressiveDiagramResult {
  title: string | null;
  stages: ProgressiveDiagramStage[];
}

function parsePythonDiagramModel(rawSource: string): ParsedDiagramModel {
  const normalizedSource = rawSource.replace(
    /^[^\n]*?(?=from\s+diagrams(?:\.[a-zA-Z_]\w*)*\s+import\b)/,
    ''
  );
  const lines = buildLogicalLines(normalizedSource);

  const importedClassCategory = new Map<string, string>();
  const dictVars = new Map<string, Record<string, string>>();
  const nodes = new Map<string, ParsedNode>();
  const clusters: ParsedCluster[] = [];
  const edges: ParsedEdge[] = [];

  let diagramTitle: string | null = null;
  let direction: 'LR' | 'TB' | 'RL' | 'BT' = 'LR';
  let graphAttrs: Record<string, string> = {};
  let hasDiagramHeader = false;

  const clusterStack: Array<{indent: number; id: string}> = [];
  let clusterCounter = 0;

  for (const line of lines) {
    const {indent, text} = line;

    // Pop any clusters whose block indentation has ended.
    while (clusterStack.length > 0 && indent <= clusterStack[clusterStack.length - 1].indent) {
      clusterStack.pop();
    }

    // 1. Imports: `from diagrams.azure.network import ApplicationGateway, Firewall as FW`
    const importMatch = text.match(/^from\s+(diagrams(?:\.[a-zA-Z_]\w*)*)\s+import\s+(.+)$/);
    if (importMatch) {
      const modulePath = importMatch[1].replace(/^diagrams\.?/, '');
      for (const part of importMatch[2].split(',')) {
        const aliasMatch = part.trim().match(/^([a-zA-Z_]\w*)(?:\s+as\s+([a-zA-Z_]\w*))?$/);
        if (aliasMatch) {
          const origName = aliasMatch[1];
          const localName = aliasMatch[2] ?? origName;
          importedClassCategory.set(localName, modulePath ? `${modulePath}` : origName);
        }
      }
      continue;
    }
    if (/^import\s+/.test(text)) continue;

    // 2. Dict variable assignment: `graph_attr = { ... }`
    const dictMatch = text.match(/^([a-zA-Z_]\w*)\s*=\s*\{([\s\S]*)\}$/);
    if (dictMatch) {
      dictVars.set(dictMatch[1], parseDictEntries(dictMatch[2]));
      continue;
    }

    // 3. `with Diagram(...)`
    const diagramMatch = text.match(/^with\s+Diagram\s*\(([\s\S]*)\)\s*(?:as\s+[a-zA-Z_]\w*)?\s*:$/);
    if (diagramMatch) {
      hasDiagramHeader = true;
      const args = diagramMatch[1];
      diagramTitle = parseFirstStringArg(args) ?? parseKeywordString(args, 'name') ?? null;
      const dirRaw = parseKeywordString(args, 'direction')?.toUpperCase();
      if (dirRaw === 'LR' || dirRaw === 'TB' || dirRaw === 'RL' || dirRaw === 'BT') {
        direction = dirRaw;
      }
      const inlineGraphAttr = args.match(/\bgraph_attr\s*=\s*\{([\s\S]*?)\}/);
      if (inlineGraphAttr) {
        graphAttrs = {...graphAttrs, ...parseDictEntries(inlineGraphAttr[1])};
      } else {
        const refGraphAttr = args.match(/\bgraph_attr\s*=\s*([a-zA-Z_]\w*)/);
        if (refGraphAttr && dictVars.has(refGraphAttr[1])) {
          graphAttrs = {...graphAttrs, ...dictVars.get(refGraphAttr[1])!};
        }
      }
      continue;
    }

    // 4. `with Cluster(...)`
    const clusterMatch = text.match(/^with\s+Cluster\s*\(([\s\S]*)\)\s*(?:as\s+[a-zA-Z_]\w*)?\s*:$/);
    if (clusterMatch) {
      const label = parseFirstStringArg(clusterMatch[1]) ?? parseKeywordString(clusterMatch[1], 'label') ?? 'Cluster';
      const parentId = clusterStack.length > 0 ? clusterStack[clusterStack.length - 1].id : null;
      const id = `cluster_${++clusterCounter}`;
      const depth = clusterStack.length;
      const palette = CLUSTER_PALETTE[depth % CLUSTER_PALETTE.length];
      clusters.push({
        id,
        label,
        parentId,
        depth,
        bgColor: palette.bg,
        borderColor: palette.border,
      });
      clusterStack.push({indent, id});
      continue;
    }

    // 5. Node assignment: `app_gw = ApplicationGateway("App Gateway + WAF\nTLS Termination")`
    const assignMatch = text.match(/^([a-zA-Z_]\w*)\s*=\s*([A-Z][a-zA-Z0-9_]*)\s*\(([\s\S]*)\)$/);
    if (assignMatch && assignMatch[2] !== 'Edge' && assignMatch[2] !== 'Diagram' && assignMatch[2] !== 'Cluster') {
      const varName = assignMatch[1];
      const className = assignMatch[2];
      const label = parseFirstStringArg(assignMatch[3]) ?? parseKeywordString(assignMatch[3], 'label') ?? varName;
      const category = importedClassCategory.get(className) ?? '';
      const clusterId = clusterStack.length > 0 ? clusterStack[clusterStack.length - 1].id : null;
      nodes.set(varName, {varName, className, category, label, clusterId});
      continue;
    }

    // 6. Relationship / edge chain: `pods >> Edge(label="TLS") >> pe_db >> db`
    if (text.includes('>>') || text.includes('<<') || text.includes(' - ') || text.includes('--')) {
      const tokens = splitEdgeChain(text);
      if (tokens.length >= 3) {
        const knownIds = new Set(nodes.keys());
        let pendingSources: string[] = parseNodeRefs(tokens[0].value, knownIds);
        let pendingEdge: {label: string; color: string; style: string; penwidth: string} | null = null;
        let lastOp = '>>';

        for (let i = 1; i < tokens.length; i += 1) {
          const tok = tokens[i];
          if (tok.kind === 'op') {
            lastOp = tok.value;
            continue;
          }
          const edgeAttrs = parseEdgeAttrs(tok.value);
          if (edgeAttrs) {
            pendingEdge = edgeAttrs;
            continue;
          }
          const targets = parseNodeRefs(tok.value, knownIds);
          if (targets.length > 0 && pendingSources.length > 0) {
            const dir: ParsedEdge['dir'] =
              lastOp === '>>' ? 'forward' : lastOp === '<<' ? 'back' : 'none';
            const attrs = pendingEdge ?? {label: '', color: '#475569', style: '', penwidth: '1.3'};
            for (const from of pendingSources) {
              for (const to of targets) {
                edges.push({
                  from,
                  to,
                  label: attrs.label,
                  color: attrs.color,
                  style: attrs.style,
                  dir,
                  penwidth: attrs.penwidth,
                });
              }
            }
            pendingSources = targets;
            pendingEdge = null;
          }
        }
      }
    }
  }

  if (nodes.size === 0 && !hasDiagramHeader) {
    throw new Error(
      'This does not look like a Python `diagrams` script. Paste code using `from diagrams import Diagram, Cluster, Edge` and `with Diagram(...):`.'
    );
  }

  if (nodes.size === 0) {
    throw new Error('No diagram nodes were found inside the `with Diagram(...)` block.');
  }

  return {diagramTitle, direction, graphAttrs, nodes, clusters, edges};
}

function renderDotFromModel(
  model: ParsedDiagramModel,
  options?: {
    highlightClusterId?: string | null;
    visibleNodeVars?: Set<string> | null;
    visibleClusterIds?: Set<string> | null;
    emphasizeClusterId?: string | null;
    stageSubtitle?: string | null;
  }
): string {
  const {diagramTitle, direction, graphAttrs, nodes, clusters, edges} = model;
  const highlightClusterId = options?.highlightClusterId ?? null;
  const visibleNodeVars = options?.visibleNodeVars ?? null;
  const visibleClusterIds = options?.visibleClusterIds ?? null;
  const emphasizeClusterId = options?.emphasizeClusterId ?? null;

  const splines = SAFE_STYLE_REGEX.test(graphAttrs.splines ?? '')
    ? graphAttrs.splines
    : graphAttrs.splines === 'spline' || graphAttrs.splines === 'ortho' || graphAttrs.splines === 'curved' || graphAttrs.splines === 'polyline'
      ? graphAttrs.splines
      : 'spline';
  const nodesep = /^[0-9.]+$/.test(graphAttrs.nodesep ?? '') ? graphAttrs.nodesep : '0.65';
  const ranksep = /^[0-9.]+$/.test(graphAttrs.ranksep ?? '') ? graphAttrs.ranksep : '0.9';
  const pad = /^[0-9.]+$/.test(graphAttrs.pad ?? '') ? graphAttrs.pad : '0.4';
  const titleFontSize = /^[0-9.]+$/.test(graphAttrs.fontsize ?? '') ? graphAttrs.fontsize : '16';

  const activeNodeVars = new Set<string>();
  if (highlightClusterId) {
    for (const node of nodes.values()) {
      if (node.clusterId === highlightClusterId) activeNodeVars.add(node.varName);
    }
  }

  const labelText = options?.stageSubtitle
    ? diagramTitle
      ? `${diagramTitle}\n${options.stageSubtitle}`
      : options.stageSubtitle
    : diagramTitle;

  const out: string[] = [];
  out.push('digraph PythonDiagram {');
  out.push(
    `  graph [rankdir=${direction}, splines=${splines}, nodesep=${nodesep}, ranksep=${ranksep}, pad=${pad}, bgcolor="white", fontname="Helvetica", fontsize=${titleFontSize}, labelloc="t", labeljust="c", compound=true${
      labelText ? `, label="${escapeDotLabel(labelText)}"` : ''
    }];`
  );
  out.push('  node [fontname="Helvetica", fontsize=10, margin="0.16,0.1"];');
  out.push('  edge [fontname="Helvetica", fontsize=9, arrowsize=0.75];');

  const renderNode = (node: ParsedNode, indentStr: string) => {
    const visual = getNodeVisualStyle(node.category, node.className);
    const badge = formatCategoryBadge(node.category, node.className);
    const isDimmed = Boolean(highlightClusterId && !activeNodeVars.has(node.varName));
    const isEmphasized = Boolean(
      (highlightClusterId && activeNodeVars.has(node.varName)) ||
        (emphasizeClusterId && node.clusterId === emphasizeClusterId)
    );
    const fill = isDimmed ? '#f8fafc' : visual.fill;
    const border = isDimmed ? '#cbd5e1' : visual.border;
    const badgeColor = isDimmed ? '#94a3b8' : visual.badgeColor;
    const textColor = isDimmed ? '#94a3b8' : '#0f172a';
    const penwidth = isEmphasized ? '2.2' : isDimmed ? '1.0' : '1.4';

    const linesHtml = node.label
      .split('\n')
      .map((l) => escapeHtml(l.trim()))
      .filter(Boolean)
      .join('<BR/>');
    const htmlLabel = `<<TABLE BORDER="0" CELLBORDER="0" CELLSPACING="1" CELLPADDING="1"><TR><TD><FONT POINT-SIZE="7.5" COLOR="${badgeColor}"><B>${escapeHtml(badge)}</B></FONT></TD></TR><TR><TD><FONT POINT-SIZE="9.5" COLOR="${textColor}">${linesHtml}</FONT></TD></TR></TABLE>>`;
    const styleAttr = visual.shape === 'box' ? 'rounded,filled' : 'filled';
    out.push(
      `${indentStr}${escapeDotId(node.varName)} [shape=${visual.shape}, style="${styleAttr}", fillcolor="${fill}", color="${border}", penwidth=${penwidth}, label=${htmlLabel}];`
    );
  };

  const renderClusterTree = (parentId: string | null, depth: number) => {
    const padIndent = '  '.repeat(depth + 1);
    const childClusters = clusters.filter(
      (c) => c.parentId === parentId && (!visibleClusterIds || visibleClusterIds.has(c.id))
    );
    const childNodes = [...nodes.values()].filter(
      (n) => n.clusterId === parentId && (!visibleNodeVars || visibleNodeVars.has(n.varName))
    );

    for (const node of childNodes) {
      renderNode(node, padIndent);
    }

    for (const cl of childClusters) {
      const isHighlighted = highlightClusterId === cl.id || emphasizeClusterId === cl.id;
      const isDimmed = Boolean(highlightClusterId && highlightClusterId !== cl.id);
      const fill = isDimmed ? '#f8fafc' : cl.bgColor;
      const border = isHighlighted ? '#0f172a' : isDimmed ? '#e2e8f0' : cl.borderColor;
      const fontColor = isDimmed ? '#94a3b8' : '#1e293b';
      const penwidth = isHighlighted ? '2.4' : '1.2';
      out.push(`${padIndent}subgraph ${cl.id} {`);
      out.push(
        `${padIndent}  label="${escapeDotLabel(cl.label)}"; style="rounded,filled"; fillcolor="${fill}"; color="${border}"; penwidth=${penwidth}; fontname="Helvetica"; fontsize=10.5; fontcolor="${fontColor}"; labeljust="l"; margin=14;`
      );
      renderClusterTree(cl.id, depth + 1);
      out.push(`${padIndent}}`);
    }
  };

  renderClusterTree(null, 0);

  for (const edge of edges) {
    if (visibleNodeVars && (!visibleNodeVars.has(edge.from) || !visibleNodeVars.has(edge.to))) {
      continue;
    }
    const isActiveEdge =
      !highlightClusterId ||
      activeNodeVars.has(edge.from) ||
      activeNodeVars.has(edge.to);
    const color = isActiveEdge ? edge.color : '#e2e8f0';
    const penwidth = highlightClusterId
      ? isActiveEdge
        ? '2.0'
        : '0.9'
      : edge.penwidth;
    const attrs: string[] = [`color="${color}"`, `penwidth=${penwidth}`];
    if (edge.label && isActiveEdge) {
      attrs.push(`label="${escapeDotLabel(edge.label)}"`, `fontcolor="${color}"`);
    }
    if (edge.style) {
      attrs.push(`style="${edge.style}"`);
    }
    if (edge.dir !== 'forward') {
      attrs.push(`dir="${edge.dir}"`);
    }
    out.push(`  ${escapeDotId(edge.from)} -> ${escapeDotId(edge.to)} [${attrs.join(', ')}];`);
  }

  out.push('}');
  return out.join('\n');
}

export function transpilePythonDiagramsToDot(rawSource: string): TranspiledDiagram {
  const warnings: string[] = [];
  const model = parsePythonDiagramModel(rawSource);
  const dot = renderDotFromModel(model);

  if (model.edges.length === 0) {
    warnings.push('No connections found (use >>, <<, or - between nodes).');
  }

  return {
    dot,
    title: model.diagramTitle,
    nodeCount: model.nodes.size,
    edgeCount: model.edges.length,
    clusterCount: model.clusters.length,
    warnings,
  };
}

/**
 * Generates step-by-step video chapters directly from a single Python `diagrams` script.
 * Each stage provides both:
 *  - `focusDot`: full diagram kept steady while spotlighting one cluster & its edges
 *  - `buildDot`: cumulative build-up revealing clusters one by one
 */
export function buildProgressiveDiagramStages(rawSource: string): ProgressiveDiagramResult {
  const model = parsePythonDiagramModel(rawSource);
  const clusterById = new Map(model.clusters.map((c) => [c.id, c]));

  // Pick every cluster that directly owns at least one node so wrapper-only parent clusters don't make empty slides.
  const populatedClusters = model.clusters.filter((cl) =>
    [...model.nodes.values()].some((n) => n.clusterId === cl.id)
  );

  const fullDot = renderDotFromModel(model);
  const stages: ProgressiveDiagramStage[] = [];

  if (populatedClusters.length === 0) {
    stages.push({
      title: model.diagramTitle || 'Overview',
      focusDot: fullDot,
      buildDot: fullDot,
    });
    return {title: model.diagramTitle, stages};
  }

  const revealedClusterIds = new Set<string>();
  const revealedNodeVars = new Set<string>();

  // Include any unclustered root nodes right from the first stage (e.g. `users = Users(...)`).
  for (const node of model.nodes.values()) {
    if (!node.clusterId) revealedNodeVars.add(node.varName);
  }

  for (const cl of populatedClusters) {
    // Add this cluster and its ancestor chain to the cumulative build set.
    let cursor: ParsedCluster | undefined = cl;
    while (cursor) {
      revealedClusterIds.add(cursor.id);
      cursor = cursor.parentId ? clusterById.get(cursor.parentId) : undefined;
    }
    for (const node of model.nodes.values()) {
      if (node.clusterId === cl.id) revealedNodeVars.add(node.varName);
    }

    const cleanStageName = cl.label.replace(/\s*\n\s*/g, ' ').trim();
    stages.push({
      title: cleanStageName,
      focusDot: renderDotFromModel(model, {
        highlightClusterId: cl.id,
        stageSubtitle: cleanStageName,
      }),
      buildDot: renderDotFromModel(model, {
        visibleClusterIds: new Set(revealedClusterIds),
        visibleNodeVars: new Set(revealedNodeVars),
        emphasizeClusterId: cl.id,
        stageSubtitle: cleanStageName,
      }),
    });
  }

  stages.push({
    title: 'Full System Overview',
    focusDot: fullDot,
    buildDot: fullDot,
  });

  return {title: model.diagramTitle, stages};
}
