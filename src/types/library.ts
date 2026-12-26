export type PageKind = 'html' | 'mermaid' | 'asy' | 'tikz' | 'plantuml' | 'diagrams' | 'lesson';

export interface FolderNode {
  id: string;
  name: string;
  parentId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface PageNode {
  id: string;
  name: string;
  kind?: PageKind;
  folderId: string | null;
  html: string;
  createdAt: number;
  updatedAt: number;
}

export interface LibraryData {
  folders: FolderNode[];
  pages: PageNode[];
}

export interface FolderSlideItem {
  id: string;
  name: string;
  kind?: PageKind;
  html: string;
}

export interface AutoNameSuggestion {
  pageName: string;
  groupName: string | null;
  kind: PageKind;
}
