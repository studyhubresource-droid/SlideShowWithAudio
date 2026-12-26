# SlideShowWithAudio — Authoring & JSON Backup Guide

This document explains how lesson backups, folder slide organization, voiceover pairing, and LaTeX / TikZ / Mermaid / Asymptote diagrams are structured and rendered in this application.

---

## 🚀 Quick-Start: Testing with the Included Backup JSON
If you want to verify all app features immediately without authoring content from scratch:
1. Open the live app at your deployed URL (e.g., GitHub Pages).
2. Click **Open** (or press `Ctrl+Shift+O`) to open the **Groups & Pages Library**.
3. Click **Import JSON Backup** and select your exported library JSON file (e.g. `html-canvas-library-2026-12-26...json`).
4. Instantly explore folders like `DBMS` (containing fully synchronized voiceovers, Mermaid E-R diagrams, sequence diagrams, and CircuiTikZ analog circuits).

---

## 1. How Backup JSON Files Work
When you export a backup from the app, it saves a `.json` file containing your folder hierarchy and page items. When you upload or import this JSON file into a deployed instance (such as GitHub Pages), the app reconstructs your exact library structure in the browser's offline storage (IndexedDB). 
- **Page ID Remapping**: The app automatically remaps internal IDs (`pg_...`) during import so references between lesson slides and folder diagrams never break.

---

## 2. Lesson Structure & Voiceover Pairing
A lesson consists of two parts separated by the voiceover marker:
```markdown
[Visual Slides / Folder Selection]
<<<VOICEOVER>>>
[Voiceover Script Segments]
```

### Folder Slide Selection (`Visuals` tab)
By default, a lesson links to all slides in its folder. You can control which slides appear and in what order using directives at the top of the visuals tab:
- `@slides: all` (or omit directive to show all folder slides)
- `@slides: id1, id2, id3` (explicit subset and order)
- `@slides: none`

### Voiceover Script Format (`Voiceover` tab)
The app splits your voiceover script into ordered segments using either:
1. **Explicit Slide Headers**: `Slide 1: Title`, `[Title]`, or `## Title`
2. **Horizontal Delimiters**: `---` or `===` between paragraphs
3. **Blank-line Paragraphs**: Default sequential order

#### Matching Priority (How Voiceovers Match Slides)
1. **Title Match**: If a voiceover segment header matches a folder slide name (case/punctuation-insensitive), they pair up instantly (e.g. `Voiceover #3: Current Mirror Circuit` pairs with the slide named `Current Mirror Circuit`).
2. **Order Sequential Pairing**: Any remaining unmatched slides and unclaimed real narration paragraphs are paired sequentially in order.
3. **Placeholders**: Any leftover `"Narration for ..."` placeholder lines are automatically detected and can be removed with a single click using the **Remove placeholders** banner. Slides without voiceover (like items 9 & 10 in your screenshot) automatically display **"No voiceover (3s hold)"** and apply a timed slide hold.

---

## 3. LaTeX, TikZ, and CircuiTikZ Authoring
TikZ, CircuiTikZ, pgfplots, tikz-cd, and chemfig diagrams compile **100% locally in the browser via WebAssembly** (using `node-tikzjax` and `@prinsss/dvi2html` running inside a Web Worker).

### Required Header Preamble
Always wrap your TikZ code in a `tikzpicture` or `circuitikz` environment. Required packages like `amsmath`, `amssymb`, and `circuitikz` are automatically detected, but you can explicitly declare them:
```latex
\usepackage{circuitikz}
\usepackage{amsmath}
\usepackage{amssymb}
\begin{document}
\begin{circuitikz}[american]
  \draw (0,0) node[ground]{} to[nmos, n=M1] (0,2)
        (0,2) -- (0,3) to[R, l=$R_{\text{ref}}$] (0,5) node[vcc]{$V_{DD}$};
\end{circuitikz}
\end{document}
```

---

## 4. Mermaid, PlantUML, Asymptote, and Python Diagrams
- **Mermaid**: Standard Mermaid flowchart/sequence/state diagram syntax. (Sequence diagrams without voiceover automatically receive a 3-second hold).
- **PlantUML**: Standard PlantUML script code.
- **Asymptote (`.asy`)**: Pure browser Asymptote 2D/3D geometry renderer with automatic Unicode math/symbol label formatting.
- **Python Diagrams**: Python `diagrams` script code; automatically builds progressive cluster build steps (Focus / Build modes).
