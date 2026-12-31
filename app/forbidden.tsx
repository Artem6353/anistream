import Link from 'next/link';

/** HTTP 403 для forbidden() (spec 8.1/8.2: сессия есть, роли в comic_pipeline_actors нет). */
export default function ForbiddenPage() {
  return (
    <div className="container" style={{ paddingTop: 48, paddingBottom: 48 }}>
      <main className="panel" style={{ maxWidth: 560, margin: '0 auto' }}>
        <h1 className="section-title">Нет доступа</h1>
        <p>
          У вашей учётной записи нет активной роли в Comics-пайплайне (operator, rights_reviewer или
          publisher). Данные очереди не раскрываются.
        </p>
        <p className="panel__note">
          Обратитесь к администратору, чтобы получить роль, или войдите под другой учётной записью.
        </p>
        <p style={{ marginBottom: 0 }}>
          <Link href="/">На главную</Link>
          {' · '}
          <Link href="/admin/login">Вход</Link>
        </p>
      </main>
    </div>
  );
}