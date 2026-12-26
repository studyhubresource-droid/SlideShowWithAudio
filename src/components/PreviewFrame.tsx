interface PreviewFrameProps {
  html: string;
  reloadKey: number;
  title?: string | null;
  pointerEventsDisabled?: boolean;
}

export function PreviewFrame({
  html,
  reloadKey,
  title,
  pointerEventsDisabled = false,
}: PreviewFrameProps) {
  return (
    <iframe
      key={reloadKey}
      srcDoc={html}
      title={title ? `${title} — live preview` : 'Live HTML preview'}
      sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads"
      referrerPolicy="no-referrer"
      allowFullScreen
      className={`block w-full h-full border-0 bg-white ${
        pointerEventsDisabled ? 'pointer-events-none select-none' : ''
      }`}
    />
  );
}
