import { API_BASE_URL } from '../config/environment';
import { getToken } from '../services/apiClient';

export async function openLocalCatalogSeriesModal(item, setSelectedSeries, setShowSeriesModal) {
  const qid = item?.local_catalog_qid || item?.qid;
  const show = (series) => {
    setSelectedSeries(series);
    setShowSeriesModal(true);
  };
  if (!qid) {
    show({ ...item, fromLocalCatalog: true, isLocalCatalogCard: true });
    return;
  }
  try {
    const token = getToken();
    const response = await fetch(
      `${API_BASE_URL}/api/catalog/local/series/${encodeURIComponent(qid)}`,
      { headers: token ? { Authorization: `Bearer ${token}` } : {} }
    );
    if (!response.ok) throw new Error('fetch');
    const detail = await response.json();
    const books = Array.isArray(detail.books) ? detail.books : [];
    show({
      ...item,
      ...detail,
      isSeriesCard: true,
      isLocalCatalogCard: true,
      fromLocalCatalog: true,
      local_catalog_qid: qid,
      name: detail.name || item.name,
      author: detail.author || item.author || '',
      books,
      totalBooks: detail.totalBooks || books.length || item.totalBooks || 1,
      cover_url: detail.cover_url || item.cover_url || null,
      description: detail.description || item.description || '',
    });
  } catch {
    show({ ...item, fromLocalCatalog: true, isLocalCatalogCard: true });
  }
}
