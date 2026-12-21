import { useEffect, useState } from 'react';
import { Asset } from 'expo-asset';
import * as FileSystem from 'expo-file-system/legacy';
import Markdown from 'react-native-markdown-display';
import { ErrorText } from './ErrorBox';
import { FormModal } from './FormModal';
import { Loading } from './Loading';

/**
 * The public legal documents (issue #3, web parity: vMTB-Veritas #97).
 *
 * The bodies live in `src/legal/*.md`, bundled as assets -- the same file the
 * web app renders, so swapping in the approved text is a file copy. This
 * component only loads and renders whichever document it is given, and never
 * touches auth state: it opens identically from signup (no session yet) and
 * from Settings.
 */

export type LegalDoc = 'privacy' | 'terms';

const SOURCES: Record<LegalDoc, number> = {
  privacy: require('../../legal/privacy.md'),
  terms: require('../../legal/terms.md'),
};

const TITLES: Record<LegalDoc, string> = {
  privacy: 'Privacy Policy',
  terms: 'Terms of Use',
};

// App palette (see src/theme/styles.ts): body copy, headings, links.
const markdownStyles = {
  body: { color: '#344054', fontSize: 15, lineHeight: 24, marginBottom: 10 },
  heading1: { color: '#111827', fontSize: 24, fontWeight: '700' as const, marginTop: 6, marginBottom: 12 },
  heading2: {
    color: '#111827',
    fontSize: 19,
    fontWeight: '700' as const,
    marginTop: 18,
    marginBottom: 8,
    borderBottomWidth: 1,
    borderBottomColor: '#e5e7eb',
    paddingBottom: 6,
  },
  heading3: { color: '#111827', fontSize: 16, fontWeight: '600' as const, marginTop: 14, marginBottom: 6 },
  paragraph: { marginBottom: 10 },
  strong: { fontWeight: '700' as const },
  em: { fontStyle: 'italic' as const },
  link: { color: '#2f6fc4' },
  blockquote: {
    backgroundColor: '#eff6ff',
    borderLeftColor: '#2f6fc4',
    borderLeftWidth: 3,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginBottom: 14,
  },
  bullet_list: { marginBottom: 12 },
  ordered_list: { marginBottom: 12 },
  list_item: { marginBottom: 4 },
  hr: { backgroundColor: '#e5e7eb', height: 1, marginTop: 16, marginBottom: 16 },
};

interface LegalModalProps {
  /** Null closes the modal. */
  doc: LegalDoc | null;
  onClose: () => void;
}

export function LegalModal({ doc, onClose }: LegalModalProps) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!doc) {
      setText(null);
      setError('');
      return;
    }
    let alive = true;
    (async () => {
      try {
        const asset = Asset.fromModule(SOURCES[doc]);
        await asset.downloadAsync();
        const body = await FileSystem.readAsStringAsync(asset.localUri ?? asset.uri);
        if (alive) {
          setText(body);
          setError('');
        }
      } catch (loadError) {
        console.warn('[legal] could not load the document', loadError);
        if (alive) {
          setText(null);
          setError('Could not load this document.');
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [doc]);

  return (
    <FormModal visible={doc !== null} title={doc ? TITLES[doc] : ''} onClose={onClose}>
      <ErrorText error={error || null} />
      {doc !== null && !error && text === null ? <Loading label="Loading…" /> : null}
      {text !== null ? <Markdown style={markdownStyles}>{text}</Markdown> : null}
    </FormModal>
  );
}
