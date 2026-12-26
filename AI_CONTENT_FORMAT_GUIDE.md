# Lecture Slideshow & Interactive Diagram Studio: Content Format Guide for External AIs

This guide specifies the exact input formats, syntax rules, conventions, and ready-to-use prompts for generating compatible lessons and diagram content using external AI models (such as ChatGPT, Claude, Gemini, DeepSeek, or custom LLMs).

---

## 1. Quick Overview of Supported Formats

The Studio is a full-featured visual lecture and diagramming platform that supports 7 primary content types:

| Type Key | Name | Primary Use Cases | Supported Libraries / Engines |
|---|---|---|---|
| `lesson` | **Synchronized Lecture** | Multi-slide animated slideshows with spoken audio narration, timeline scrubbing, and zoom/pan | Web Speech API, PanZoom SVG, Multi-format slide deck |
| `mermaid` | **Mermaid Diagrams** | Flowcharts, Sequence, Class, State, ER, Mindmap, Gantt | Mermaid.js v13 |
| `asy` | **Asymptote Vector Graphics** | Mathematical drawings, geometry, physics illustrations, coordinate axes | Asymptote-Web (WebAssembly) |
| `tikz` | **TikZ & CircuiTikZ** | High-precision scientific diagrams, electrical circuit schematics, logic gates | TikZJax (LaTeX to SVG engine) |
| `plantuml` | **PlantUML** | UML class/sequence/component diagrams, network topologies (`nwdiag`) | PlantUML Core |
| `diagrams` | **Python Cloud Architecture** | AWS, GCP, Azure, Kubernetes, On-Prem infrastructure diagrams | Python `diagrams` syntax translated to Graphviz DOT |
| `html` | **Interactive HTML / SVG** | Custom interactive widgets, SVG canvas, styled responsive explainers | HTML5, SVG, CSS, JavaScript |

---

## 2. Lesson Format Specification (`lesson`)

A **Lesson** combines visual slides with spoken narration. There are two primary workflows:

### Workflow A: Folder-Backed Slideshow (Modular & Reusable — Recommended)

In this workflow, diagram files exist as individual files inside a folder (e.g. `Architecture.mmd`, `Circuits.tikz`, `Geometry.asy`). One or more `lesson` files in that folder can reuse and sequence those slides without duplicating diagram code.

#### Visuals Tab Directives:
- `@slides: all` — Includes all diagram files in the folder in their natural folder order.
- `@slides: slideId1, slideId2, slideId3` or `@slides: Name 1, Name 2` — Includes a specific subset of slides in the specified order.
- `@slides: none` — Deselects all slides.

#### Voiceover Script Tab Format:
Write one section per slide. You can label segments using any of the following standard header conventions:
```markdown
Slide 1: Overview
Welcome to the system overview. This diagram illustrates our client-server architecture.

Slide 2: Data Pipeline
Next, let us trace how events flow from the ingestion buffer into the analytics engine.

Slide 3: Failure Recovery
Finally, here is how the failover cluster recovers whenever the primary replica disconnects.
```

**Alternative segment labeling patterns supported:**
- `Slide 1: [Slide Title]`
- `[Slide Title]`
- `## [Slide Title]`
- Blank-line-separated paragraphs (slides are matched sequentially)

> **Auto-Recognition Feature**: If the voiceover header matches the title or filename of a slide in the folder (e.g. `Slide: Epicyclic Gear and Wedge Diagram`), the app automatically pairs that narration with that slide!

---

### Workflow B: Standalone All-In-One Lesson (`<<<VOICEOVER>>>`)

When you want a self-contained single file that contains both visual diagram code and narration:

```text
[Visual Slides separated by === SLIDE === or ---]

<<<VOICEOVER>>>

[Spoken Narration segments separated by blank lines or Slide X: headers]
```

#### Example 1: Multi-Slide Graphviz / Architecture Lesson
```text
digraph Slide1 {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fillcolor="#e0f2fe", fontname="sans-serif"];
  User -> WebApp -> Database;
}

=== SLIDE ===

digraph Slide2 {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fillcolor="#fef3c7", fontname="sans-serif"];
  WebApp -> Cache [label="Cache Check"];
  Cache -> Database [label="Miss"];
}

=== SLIDE ===

digraph Slide3 {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fillcolor="#dcfce7", fontname="sans-serif"];
  Database -> Replica [label="Replication"];
  WebApp -> Analytics [label="Async logs"];
}

<<<VOICEOVER>>>

Slide 1: Basic Architecture
In our initial design, requests from the user flow directly through the web application layer to the persistent database.

Slide 2: Caching Layer
To reduce load on the primary store, we introduce a fast in-memory caching tier between the web application and the database.

Slide 3: High Availability and Analytics
For fault tolerance, the database replicates writes to read-replicas, while background logs stream asynchronously to analytics.
```

#### Example 2: Multi-Slide Mermaid Lesson
```text
flowchart TD
    Client --> API[API Gateway]
    API --> ServiceA[Auth Service]

---

flowchart TD
    API[API Gateway] --> ServiceB[Payment Service]
    ServiceB --> DB[(Stripe / Vault)]

<<<VOICEOVER>>>

Slide 1: Authentication Gateway
First, incoming requests reach the API gateway, which routes token validation to our authentication service.

Slide 2: Payment Pipeline
Once verified, requests to process transactions are dispatched safely to our isolated payment service.
```

---

## 3. Diagram Formats & Syntax Guidelines

### A. Mermaid (`mermaid`)
Use standard Mermaid syntax. Do not wrap in Markdown fences when saving to file.
```mermaid
---
title: Order Fulfillment Lifecycle
---
stateDiagram-v2
    [*] --> Pending
    Pending --> Processing : Payment Confirmed
    Processing --> Shipped : Carrier Dispatched
    Shipped --> Delivered : Customer Signed
    Delivered --> [*]
```
**Supported Diagrams**: `flowchart TD/LR`, `sequenceDiagram`, `classDiagram`, `stateDiagram-v2`, `erDiagram`, `mindmap`, `timeline`, `gitGraph`, `pie`.

---

### B. Asymptote (`asy`)
Use standard Asymptote C-like syntax. Always define `size(...)`.
```asy
// Vector Geometry & Coordinate Plane
size(320);
import geometry;

draw(unitcircle, deepblue + 1.2);
dot((0,0), red);
label("$O$", (0,0), SW);

draw((-1.3,0)--(1.3,0), Arrow);
label("$x$", (1.3,0), E);

draw((0,-1.3)--(0,1.3), Arrow);
label("$y$", (0,1.3), N);

pair P = dir(45);
dot(P, darkgreen);
draw((0,0)--P, darkgreen + 1.2);
label("$P(\cos\theta, \sin\theta)$", P, NE);
```

---

### C. TikZ & CircuiTikZ (`tikz`)
Use valid LaTeX TikZ or CircuiTikZ syntax. Do not wrap in full `\documentclass` preamble; start directly with `\begin{tikzpicture}` or `\begin{circuitikz}`.
```latex
\begin{circuitikz}[american, scale=1.1]
  \draw (0,0) to[sV, l=$V_{\text{in}}(t)$] (0,3)
        to[R, l=$R_1$, f>=$i(t)$] (3,3)
        to[C, l=$C_1$] (3,0)
        -- (0,0);
  \draw (3,3) -- (4.5,3) node[right] {$V_{\text{out}}^+$};
  \draw (3,0) -- (4.5,0) node[right] {$V_{\text{out}}^-$};
  \node[ground] at (0,0) {};
\end{circuitikz}
```

---

### D. PlantUML (`plantuml`)
Start with `@startuml` and end with `@enduml`.
```plantuml
@startuml
skinparam backgroundColor #FAFAFA
skinparam sequenceMessageAlign center

actor User
participant "API Gateway" as GW
database "User Store" as DB

User -> GW: POST /login (credentials)
activate GW
GW -> DB: Query user record
activate DB
DB --> GW: User hash & salt
deactivate DB

alt Valid Credentials
    GW --> User: 200 OK + JWT Bearer
else Invalid Credentials
    GW --> User: 401 Unauthorized
end
deactivate GW
@enduml
```

---

### E. Python Cloud Architecture Diagrams (`diagrams`)
Write standard Python code using the popular `diagrams` library. The studio automatically parses this into an interactive, zoomable Graphviz architecture diagram with progressive build stages.
```python
from diagrams import Cluster, Diagram, Edge
from diagrams.aws.compute import ECS
from diagrams.aws.database import RDS
from diagrams.aws.network import ELB, Route53

with Diagram("Web Service Topology", show=False, direction="LR"):
    dns = Route53("DNS")
    lb = ELB("Load Balancer")

    with Cluster("Microservices VPC"):
        services = [ECS("Worker 1"), ECS("Worker 2")]

    db = RDS("Primary DB")

    dns >> Edge(color="darkorange") >> lb
    lb >> services
    services >> Edge(color="blue") >> db
```

---

### F. Interactive HTML / SVG (`html`)
Clean, standard HTML5 with inline or `<style>` CSS. Do not include external CDN scripts that block offline rendering.
```html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <style>
    body { font-family: system-ui, sans-serif; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; background: #f8fafc; }
    .card { background: white; padding: 2rem; border-radius: 12px; box-shadow: 0 4px 12px rgba(0,0,0,0.08); max-width: 480px; }
    h2 { margin-top: 0; color: #0f172a; }
    p { color: #475569; line-height: 1.6; }
  </style>
</head>
<body>
  <div class="card">
    <h2>Interactive Simulation</h2>
    <p>This page demonstrates responsive educational layouts rendered directly in the studio frame.</p>
  </div>
</body>
</html>
```

---

## 4. Ready-to-Copy Prompts for External AIs

Copy and paste either of the following prompts into ChatGPT, Claude, Gemini, or DeepSeek when asking them to generate content for this app.

### Prompt Template 1: Generating a Synchronized Lesson File
```text
I am using a lecture slideshow studio that parses synchronized multi-slide visual presentations with audio narration.

Please generate a complete lecture on the topic: "[INSERT YOUR TOPIC HERE]".

REQUIREMENTS:
1. Provide between 3 to 6 distinct slides.
2. Separate each visual slide with the exact line: === SLIDE ===
3. For the visuals, use either Graphviz DOT syntax (digraph { ... }) or Mermaid syntax (flowchart TD ...).
4. After the last slide, provide the exact marker on its own line:
<<<VOICEOVER>>>
5. Follow the marker with natural spoken narration for each slide. Format each narration segment with a clear header:
Slide 1: [Slide Title]
[2-4 conversational, clear sentences explaining the diagram]

Slide 2: [Slide Title]
[2-4 conversational, clear sentences explaining the next diagram]

6. Output ONLY the raw content. Do not include conversational pleasantries, markdown introduction text, or backtick wraps around the entire file.
```

---

### Prompt Template 2: Generating a Modular Folder of Diagrams + Companion Lesson
```text
I am creating an educational module in my lecture studio on the topic: "[INSERT YOUR TOPIC HERE]".

Please generate a modular set of files that will be placed in a single folder:

1. Provide 3 to 5 separate diagram files. For each file, specify:
   - Filename (e.g., "1_overview.mmd", "2_circuit.tikz", "3_math.asy", or "4_cloud.py")
   - The diagram code using the appropriate syntax (Mermaid, TikZ, Asymptote, PlantUML, or Python diagrams).

2. Provide a companion "lesson.txt" file for the voiceover narration:
   - In the Visuals section, put:
     @slides: all
   - After the marker <<<VOICEOVER>>>, write high-quality spoken audio narration for each diagram matching its title:
     Slide 1: [Title of First Diagram]
     [Spoken narration...]

     Slide 2: [Title of Second Diagram]
     [Spoken narration...]

Format each file clearly so I can copy and paste or save each one individually.
```

---

## 5. Audio & Interaction Features
- **Speech Synthesis**: Plays narration using the browser's native Web Speech synthesis engine.
- **Intra-Slide Scrubbing**: Clicking anywhere along the progress bar scrubs directly into that percentage of the audio narration sentence and continues smooth playback.
- **Pan & Zoom**: Every SVG and vector diagram includes mousewheel zoom, pinch zoom, pan dragging, and reset controls.
- **Keyboard Shortcuts**:
  - `Space`: Play / Pause playback
  - `Left Arrow` / `Right Arrow`: Previous / Next slide
  - `Ctrl + Enter` / `Cmd + Enter`: Render preview immediately

---

## 6. Hosting Directly from GitHub Pages (Chrome, Edge & Mobile Browsers)

Simply changing a GitHub URL (such as `raw.githubusercontent.com` or `htmlpreview.github.io`) will **not** run a Vite/React app. Instead, publish the built site using **GitHub Pages** via the included workflow `.github/workflows/deploy-pages.yml`:

1. Push this repository to GitHub (branch `main`).
2. Open **Settings → Pages** in your GitHub repository.
3. Under **Build and deployment → Source**, select **GitHub Actions**.
4. After the workflow finishes, open `https://<your-username>.github.io/<repo-name>/` in Chrome, Microsoft Edge, or any mobile browser.

### What works on static GitHub Pages vs. with the Node server (`server.ts`)
- **Works 100% in-browser (Desktop & Mobile, no backend needed)**:
  - HTML / SVG previews
  - Mermaid diagrams (`mermaid`)
  - PlantUML diagrams (`@plantuml/core` bundled under `vendor/plantuml/`)
  - Python `diagrams` syntax (rendered via `@viz-js/viz` WebAssembly)
  - Asymptote vector graphics (runs via WebAssembly under `vendor/asymptote/`; automatically falls back to built-in stroke labels without `/api/render/asy-labels`)
  - Multi-slide Lesson Player, folder-shared slides, Web Speech audio playback, intra-segment scrubbing, pan/zoom, and local browser folder library
- **Requires running `server.ts` (`npm run build && npm run start`)**:
  - Live **TikZ / CircuiTikZ** LaTeX compilation (`POST /api/render/tikz` using `node-tikzjax`)
  - Computer Modern LaTeX label overlays for Asymptote (`POST /api/render/asy-labels`)

