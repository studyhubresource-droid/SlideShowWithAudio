# AI Prompt & JSON Specification for SlideShowWithAudio

If you are using an external AI (like ChatGPT or Claude) to generate lesson JSON backup files to upload into your app, share this exact specification and prompt with that AI so it formats the JSON correctly.

---

## 📋 Prompt to Give Your External AI

> "Please generate a complete JSON backup file for the **SlideShowWithAudio** web application. 
> 
> The JSON structure must contain two top-level arrays: `folders` and `pages`.
> 
> 1. **`folders`**: An array of folder objects with:
>    - `id`: string (e.g. `"fld_1"`)
>    - `name`: string (e.g. `"Database Management Systems"`)
>    - `parentId`: `null` (or string ID if nested)
>    - `createdAt`: epoch timestamp (number)
>    - `updatedAt`: epoch timestamp (number)
> 
> 2. **`pages`**: An array of page objects with:
>    - `id`: string (e.g. `"pg_1"`, `"pg_lesson"`)
>    - `name`: string (display title in the folder tree)
>    - `kind`: one of `"mermaid"`, `"tikz"`, `"asy"`, `"plantuml"`, `"diagrams"`, `"html"`, or `"lesson"`
>    - `folderId`: string matching a folder `id` (or `null` for root)
>    - `html`: string containing the diagram code or lesson packed content
>    - `createdAt`: epoch timestamp (number)
>    - `updatedAt`: epoch timestamp (number)
> 
> For **lesson** pages (`kind: "lesson"`), the `html` field must be formatted as:
> ```markdown
> @slides: all
> <<<VOICEOVER>>>
> Slide 1: [Exact Title of Diagram Page]
> Narration script for slide 1...
> 
> Slide 2: [Exact Title of Diagram Page]
> Narration script for slide 2...
> ```
> 
> Please output valid JSON only."

---

## 🗂️ Exact JSON Schema Example

```json
{
  "folders": [
    {
      "id": "fld_dbms",
      "name": "Database Management Systems",
      "parentId": null,
      "createdAt": 1711200000000,
      "updatedAt": 1711200000000
    }
  ],
  "pages": [
    {
      "id": "pg_er",
      "name": "Entity Relationship Diagram",
      "kind": "mermaid",
      "folderId": "fld_dbms",
      "html": "flowchart LR\n  Customer[Customer] -->|places| Order[Order]",
      "createdAt": 1711200000000,
      "updatedAt": 1711200000000
    },
    {
      "id": "pg_circuit",
      "name": "Current Mirror Circuit",
      "kind": "tikz",
      "folderId": "fld_dbms",
      "html": "\\usepackage{circuitikz}\n\\begin{document}\n\\begin{circuitikz}[american]\n  \\draw (0,0) node[ground]{} to[nmos, n=M1] (0,2);\n\\end{circuitikz}\n\\end{document}",
      "createdAt": 1711200000000,
      "updatedAt": 1711200000000
    },
    {
      "id": "pg_lesson_main",
      "name": "DBMS Full Lecture",
      "kind": "lesson",
      "folderId": "fld_dbms",
      "html": "@slides: all\n<<<VOICEOVER>>>\nSlide 1: Entity Relationship Diagram\nWelcome to our review of entity relationship modeling and customer order placement.\n\nSlide 2: Current Mirror Circuit\nNext, let us analyze the bias current regulation in this MOSFET circuit.",
      "createdAt": 1711200000000,
      "updatedAt": 1711200000000
    }
  ]
}
```
