import type {About, AboutSystem} from '@taskcup/shared';
import type {WebFeature} from '../../feature';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Badge, Loading, Notice, Title} from '../../ui/components';
import {useResource} from '../../ui/hooks';
import {nodeStateStyle} from '../cluster/NodeCards';
import {aboutPath, useVersionLabel} from './version';

const releasePage = (version: string) => 'https://github.com/cupnap/taskcup/releases/tag/v' + encodeURIComponent(version);

function SystemStatus() {
  const {t,number,date} = useText();
  const label = useVersionLabel();
  const {data,error} = useResource<AboutSystem>('/admin/about');
  return <section>
    <h2>{t('about.system')}</h2>
    <Notice error={error}/>
    {data ? <dl className="panel about-facts">
      <div><dt>{t('about.servers')}</dt>{data.servers.map((server,index)=><dd key={index}>
        {label(server.version)}<Badge variant={nodeStateStyle[server.state]} text={t(`cluster.state.${server.state}`)}/>
      </dd>)}</div>
      <div><dt>{t('about.database')}</dt><dd>
        {t('cluster.databaseVersion',{version:number(data.database.major)})}
        <Badge variant={data.database.writable ? 'live' : 'cluster-warning'}
          text={t(data.database.writable ? 'cluster.writable' : 'cluster.readOnly')}/>
      </dd></div>
      {data.database.updatedAt && <div><dt>{t('about.databaseUpdated')}</dt>
        <dd><time dateTime={data.database.updatedAt}>{date(data.database.updatedAt)}</time></dd></div>}
    </dl> : !error && <Loading/>}
  </section>;
}

export function AboutPage() {
  const {t,date} = useText();
  const {user} = useSession();
  const label = useVersionLabel();
  const {data,error} = useResource<About>(user && !user.anonymous ? '/about' : null);
  return <div className="about-page">
    <Title title={t('about.title')}/>
    <Notice error={error}/>
    {data ? <div className="panel">
      <dl className="about-facts">
        <div><dt>{t('about.version')}</dt><dd>{t('about.release',{version:label(data.version)})}</dd></div>
        {data.releasedAt && <div><dt>{t('about.released')}</dt>
          <dd><time dateTime={data.releasedAt}>{date(data.releasedAt)}</time></dd></div>}
      </dl>
      {data.version && <p className="about-changes">
        <a href={releasePage(data.version)} target="_blank" rel="noreferrer">{t('about.changes')}</a>
      </p>}
    </div> : !error && <Loading/>}
    {user?.actions?.includes('about.system') && <SystemStatus/>}
  </div>;
}

export default {pages:[{path:aboutPath,element:<AboutPage/>}]} satisfies WebFeature;
