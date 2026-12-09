/**
 * Pipeline recherche / sources : priorités **catalogue local > Wikidata > Open Library > Google Books**
 * (aligné sur `sourceMerge.js` pour la modale série ; ici : cartes recherche + quotas partagés).
 */

import { normalizeTitleKey } from './sourceMerge';

/** Quotas par défaut pour `enrichVolumeRowsGoogleBooksIsbnThenIntitle` (modale série). */
export const DEFAULT_SERIES_MODAL_GOOGLE_BOOKS = {
  maxIsbn: 6,
  maxIntitle: 3,
};

function seriesCardDedupKey(card) {
  const name = card?.name || card?.title || '';
  const author = card?.author || '';
  return `${normalizeTitleKey(name)}|${normalizeTitleKey(author).slice(0, 48)}`;
}

/**
 * Priorité Wikidata : si une carte série Wikidata statique existe pour le même nom de
 * série normalisé qu'une autre carte série (Open Library, curée ou saga), on conserve la
 * carte WD et on retire les doublons non-WD. La couverture et les tomes des cartes retirées
 * sont récupérés sur la carte WD si elle en manque (meilleure UX, source unique).
 *
 * @param {object[]} finalResults résultats mélangés (séries + livres)
 * @returns {object[]}
 */
export function dedupeWikidataStaticSeriesOverOpenLibrary(finalResults) {
  if (!Array.isArray(finalResults) || finalResults.length === 0) return finalResults;

  // Carte WD de référence par clé (titre|auteur normalisé)
  const wdByKey = new Map();
  finalResults.forEach((item) => {
    if (item?.isSeriesCard && item.isStaticWikidataCard && item.wikidata_qid) {
      const k = seriesCardDedupKey(item);
      if (!wdByKey.has(k)) wdByKey.set(k, item);
    }
  });
  if (wdByKey.size === 0) return finalResults;

  // Récupérer couverture / tomes des doublons non-WD vers la carte WD correspondante.
  // Le catalogue local n'est pas une source à absorber : il reste prioritaire.
  finalResults.forEach((item) => {
    if (!item?.isSeriesCard || item.isStaticWikidataCard || item.isLocalCatalogCard) return;
    const wd = wdByKey.get(seriesCardDedupKey(item));
    if (!wd) return;
    if (!wd.cover_url && item.cover_url) wd.cover_url = item.cover_url;
    if ((!Array.isArray(wd.books) || wd.books.length === 0) && Array.isArray(item.books) && item.books.length) {
      wd.books = item.books;
    }
  });

  return finalResults.filter((item) => {
    if (!item?.isSeriesCard || item.isStaticWikidataCard || item.isLocalCatalogCard) return true;
    const k = seriesCardDedupKey(item);
    return !wdByKey.has(k);
  });
}

/**
 * Déduplication finale des cartes série par NOM normalisé (indépendamment de l'auteur).
 * Garantit une seule carte par série, même si plusieurs sources la produisent
 * (catalogue local + curé + Wikidata + saga + heuristique).
 * Priorité : catalogue local, puis Wikidata, sinon meilleur relevanceScore.
 * La couverture, les tomes et le total le plus élevé sont reportés sur la carte conservée.
 *
 * @param {object[]} results résultats mélangés (séries + livres)
 * @returns {object[]}
 */
export function dedupeSeriesCardsByName(results) {
  if (!Array.isArray(results) || results.length === 0) return results;

  const sourceRank = (card) => (card.isLocalCatalogCard ? 2 : card.isStaticWikidataCard ? 1 : 0);

  const isBetter = (candidate, current) => {
    const candRank = sourceRank(candidate);
    const curRank = sourceRank(current);
    if (candRank !== curRank) return candRank > curRank;
    return (candidate.relevanceScore || 0) > (current.relevanceScore || 0);
  };

  const winnerByName = new Map(); // nameKey → carte conservée
  const nonSeries = [];
  const seriesOrder = [];

  results.forEach((item) => {
    if (!item?.isSeriesCard) {
      nonSeries.push(item);
      return;
    }
    const key = normalizeTitleKey(item.name || item.title || '');
    if (!key) {
      seriesOrder.push(item);
      return;
    }
    const current = winnerByName.get(key);
    if (!current) {
      winnerByName.set(key, item);
      seriesOrder.push(key);
      return;
    }
    const winner = isBetter(item, current) ? item : current;
    const loser = winner === item ? current : item;
    if (!winner.cover_url && loser.cover_url) winner.cover_url = loser.cover_url;
    if ((!Array.isArray(winner.books) || winner.books.length === 0) && Array.isArray(loser.books) && loser.books.length) {
      winner.books = loser.books;
    }
    // Compléter l'auteur si la carte gagnante (souvent Wikidata) n'en a pas.
    if (!winner.author && loser.author) winner.author = loser.author;
    // Ne récupérer le total du perdant que si le gagnant n'en a pas (ne pas écraser
    // un total curé faisant autorité par un simple nombre de livres trouvés).
    if (!(winner.totalBooks > 0) && loser.totalBooks > 0) winner.totalBooks = loser.totalBooks;
    winner.relevanceScore = Math.max(winner.relevanceScore || 0, loser.relevanceScore || 0);
    winnerByName.set(key, winner);
  });

  const dedupedSeries = seriesOrder.map((entry) =>
    typeof entry === 'string' ? winnerByName.get(entry) : entry
  );
  return [...dedupedSeries, ...nonSeries];
}

function localBookKey(item) {
  const title = item?.title || item?.display_title || item?.name || '';
  const author = item?.author || '';
  return `${normalizeTitleKey(title)}|${normalizeTitleKey(author).slice(0, 48)}`;
}

/**
 * Retire Wikidata / Open Library quand le catalogue local a déjà la même série
 * (même nom, ou même qid) ou le même livre (titre + auteur).
 * Une couverture manquante sur la fiche locale est reprise de la carte retirée.
 *
 * @param {object[]} results
 * @returns {object[]}
 */
export function dropSecondaryDuplicatesOfLocalCatalog(results) {
  if (!Array.isArray(results) || results.length === 0) return results;

  const localSeriesNames = new Map();
  const localQids = new Set();
  const localBookKeys = new Set();
  results.forEach((item) => {
    if (!item?.isLocalCatalogCard) return;
    const nameKey = normalizeTitleKey(item.name || item.title || '');
    if (item.isSeriesCard && nameKey && !localSeriesNames.has(nameKey)) {
      localSeriesNames.set(nameKey, item);
    }
    if (!item.isSeriesCard && nameKey) localBookKeys.add(localBookKey(item));
    const qid = item.local_catalog_qid || item.wikidata_qid;
    if (qid) localQids.add(String(qid));
  });
  if (localSeriesNames.size === 0 && localQids.size === 0 && localBookKeys.size === 0) {
    return results;
  }

  const absorb = (local, other) => {
    if (!local || !other) return;
    if (!local.cover_url && other.cover_url) local.cover_url = other.cover_url;
    if ((!Array.isArray(local.books) || local.books.length === 0) && Array.isArray(other.books) && other.books.length) {
      local.books = other.books;
    }
    if (!local.author && other.author) local.author = other.author;
  };

  return results.filter((item) => {
    if (item?.isLocalCatalogCard) return true;
    const qid = item?.wikidata_qid || item?.local_catalog_qid;
    if (qid && localQids.has(String(qid))) {
      const local = results.find(
        (row) => row?.isLocalCatalogCard && String(row.local_catalog_qid || row.wikidata_qid) === String(qid)
      );
      absorb(local, item);
      return false;
    }
    if (item?.isSeriesCard) {
      const nameKey = normalizeTitleKey(item.name || item.title || '');
      const local = nameKey ? localSeriesNames.get(nameKey) : null;
      if (local) {
        absorb(local, item);
        return false;
      }
      return true;
    }
    const titleKey = normalizeTitleKey(item.title || item.display_title || item.name || '');
    if (titleKey && localSeriesNames.has(titleKey)) return false;
    if (titleKey && localBookKeys.has(localBookKey(item))) return false;
    return true;
  });
}

/**
 * Catégorie livre/série (roman | bd | manga) à partir d’une entrée recherche Wikidata statique.
 * @param {object} entry ligne API `/api/static-wikidata/series/search` (lite)
 */
export function inferCategoryFromWikidataSearchEntry(entry) {
  if (!entry || typeof entry !== 'object') return 'roman';
  // Catégorie calculée côté backend (type Wikidata P31 + genres P136) : on lui fait confiance.
  if (entry.category === 'manga' || entry.category === 'bd' || entry.category === 'roman') {
    return entry.category;
  }
  const blob = [
    entry.name,
    entry.name_fr,
    entry.name_en,
    entry.label,
    entry.type,
    entry.author_label,
    entry.author,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  // Light novel = prose → roman (pas Romans graphiques)
  if (/\blight novel\b/i.test(blob)) {
    return 'roman';
  }
  if (
    /\b(manga|manhwa|manhua|webtoon|sh[ōo]nen|shounen|seinen|josei|kodomo|sh[ōo]jo)\b/i.test(
      blob
    )
  ) {
    return 'manga';
  }
  if (
    /\b(comic books?|comic strips?|graphic novels?|roman graphique|bande dessin[ée]e|fumetti|franco-belgian)\b/i.test(
      blob
    )
  ) {
    return 'bd';
  }
  return 'roman';
}
