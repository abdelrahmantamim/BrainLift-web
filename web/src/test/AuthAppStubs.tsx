import { useLocation } from 'react-router-dom';

/** Stands in for every screen behind sign-in; shows where the router ended up. */
export function AppPage() {
  const location = useLocation();
  return <div data-testid="app-page">{`${location.pathname}${location.search}${location.hash}`}</div>;
}

export function PublicPage({ name }: { name: string }) {
  return <div data-testid="public-page">{name}</div>;
}
