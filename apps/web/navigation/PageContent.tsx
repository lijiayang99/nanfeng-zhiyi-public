import type { ComponentProps } from 'react';
import {HistoryWindow} from '../pages/HistoryWindow.tsx';
import { Mail } from '../pages/Mailbox.tsx';
import { MailPrivacyBoundary } from '../pages/MailPrivacyBoundary.tsx';
import { PhotoCollections } from '../pages/PhotoSets.tsx';
import { Ideas } from '../pages/Ideas.tsx';
import { Treasures } from '../pages/Treasures.tsx';
import { Together } from '../pages/Together.tsx';
import { Moments } from '../moments.tsx';
import { Calendar } from '../pages/Calendar.tsx';
import { DevicesPage } from '../pages/Devices.tsx';
import { DutyPanel } from '../pages/DutyPanel.tsx';
import { Library } from '../pages/Library.tsx';
import { LibraryAlbum } from '../pages/LibraryAlbum.tsx';
import { StylePanel } from '../pages/StylePanel.tsx';
import type { Page } from './pages.ts';

type PageData = {
  mail: ComponentProps<typeof Mail> & Omit<ComponentProps<typeof MailPrivacyBoundary>, 'children'>;
  photoSets: ComponentProps<typeof PhotoCollections>;
  ideas: ComponentProps<typeof Ideas>;
  treasures: ComponentProps<typeof Treasures>;
  history: ComponentProps<typeof HistoryWindow>;
  us: ComponentProps<typeof Together>;
  devices: ComponentProps<typeof DevicesPage>;
  library: Omit<ComponentProps<typeof Library>, 'page'>;
  album: ComponentProps<typeof LibraryAlbum>;
  anniversary: ComponentProps<typeof Calendar>;
  duty: ComponentProps<typeof DutyPanel>;
  style: ComponentProps<typeof StylePanel>;
  moments: Omit<ComponentProps<typeof Moments>, 'items' | 'locate' | 'recalled' | 'albumRevision' | 'viewAlbum'> & {
    items?: ComponentProps<typeof Moments>['items'];
    reload(): void;
  };
};

const renderPage = {
  mail: ({ mail: { privacy, intercept, headerLeave, leave, ...props } }) =>
    <MailPrivacyBoundary privacy={privacy} intercept={intercept} headerLeave={headerLeave} leave={leave}>
      {contentBack => <Mail {...props} intercept={contentBack}/>}
    </MailPrivacyBoundary>,
  photoSets: data => <PhotoCollections {...data.photoSets}/>,
  ideas: data => <Ideas {...data.ideas}/>,
  treasures: data => <Treasures {...data.treasures}/>,
  history: data => <HistoryWindow {...data.history}/>,
  us: data => <Together {...data.us} />,
  search: data => <Library page="search" {...data.library} />,
  images: data => <LibraryAlbum {...data.album} />,
  favorites: data => <Library page="favorites" {...data.library} />,
  anniversary: data => <Calendar {...data.anniversary} />,
  moments: ({ album, library, moments: { items, reload, ...forms } }) => items ? <Moments locate={library.locate} recalled={library.recalled}
    albumRevision={album.revision} viewAlbum={album.view} items={items} {...forms} /> :
    <button className="option" onClick={reload}>重新打开时光簿</button>,
  duty: data => <DutyPanel {...data.duty} />,
  style: data => <StylePanel {...data.style} />,
  devices: data => <DevicesPage {...data.devices} />,
} satisfies Record<Page, (data: PageData) => React.JSX.Element>;

export function PageContent({ page, data }: { page: Page; data: PageData }) {
  return renderPage[page](data);
}
