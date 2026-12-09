import { bookService } from '../../services/bookService';
import { toast } from 'react-hot-toast';
import { openStaticWikidataSeriesModal } from '../../utils/openStaticWikidataSeries';
import { openLocalCatalogSeriesModal } from '../../utils/openLocalCatalogSeries';
import {
  attributeBookToSeries,
  evaluateOwnedSeriesForDisplay,
  volumeNumberForBook,
} from '../../utils/seriesAttribution';
import { isCompletedStatus } from '../../utils/bookDisplay';
import { isUsableSynopsis, looksEnglish } from '../../utils/synopsisQuality';
import { normalizeForSearch } from '../../utils/helpers';
import { API_BASE_URL } from '../../config/environment';
import logger from '../../utils/logger';
import { getToken } from '../../services/apiClient';

/** Clés de dédoublonnage titre (FR/EN) pour éviter livre + série rétrogradée du même ouvrage. */
function workTitleKeys(book) {
  const keys = new Set();
  const add = (t) => {
    const n = normalizeForSearch(t);
    if (n && n.length >= 4) keys.add(n);
  };
  add(book?.title);
  add(book?.original_title);
  add(book?.name);
  add(book?.display_title);
  // Alias courants EN ↔ FR (même œuvre)
  const joined = [...keys].join(' ');
  if (joined.includes('old man') && joined.includes('sea')) {
    add('le vieil homme et la mer');
  }
  if (joined.includes('vieil homme') && joined.includes('mer')) {
    add('the old man and the sea');
  }
  return keys;
}

function authorKey(book) {
  return normalizeForSearch((book?.author || '').split(',')[0] || '');
}

function isSameWork(a, b) {
  const aKeys = workTitleKeys(a);
  const bKeys = workTitleKeys(b);
  if (![...aKeys].some((k) => bKeys.has(k))) return false;
  const aa = authorKey(a);
  const ba = authorKey(b);
  // Même auteur, ou auteur manquant d'un côté
  if (!aa || !ba) return true;
  return aa === ba || aa.includes(ba) || ba.includes(aa);
}

// Composant BookActions pour gérer toutes les actions liées aux livres
const BookActions = {
  // Fonction pour charger tous les livres
  async loadBooks(setLoading, setBooks) {
    try {
      setLoading(true);
      
      const booksData = await bookService.getBooks();
      
      let next = null;
      if (Array.isArray(booksData)) {
        next = booksData;
      } else if (booksData && Array.isArray(booksData.books)) {
        next = booksData.books;
      } else if (booksData && Array.isArray(booksData.items)) {
        next = booksData.items;
      } else {
        logger.warn(' Format de données inattendu pour les livres:', booksData);
      }

      if (Array.isArray(next)) {
        // Ne pas remplacer une bibliothèque affichée par une liste vide (erreur réseau / cache SW)
        setBooks((prev) => {
          if (next.length === 0 && Array.isArray(prev) && prev.length > 0) {
            logger.warn('[loadBooks] Réponse vide ignorée, conservation de l’état local');
            return prev;
          }
          return next;
        });
      }
    } catch (error) {
      logger.error('Erreur lors du chargement des livres:', error);
      // Ne JAMAIS vider la bibliothèque affichée (cache local / session)
      setBooks((prev) => {
        if (Array.isArray(prev) && prev.length > 0) return prev;
        const cached = bookService.getCachedBooks?.() || null;
        return Array.isArray(cached) && cached.length ? cached : prev;
      });
      toast.error('Erreur réseau — bibliothèque locale conservée');
    } finally {
      setLoading(false);
    }
  },

  // Fonction pour charger les statistiques
  async loadStats(setStats) {
    try {
      const stats = await bookService.getStats();
      setStats(stats);
    } catch (error) {
      logger.error('Erreur lors du chargement des statistiques:', error);
      toast.error('Erreur lors du chargement des statistiques');
    }
  },

  // Fonction pour rechercher des séries
  async searchSeries(query) {
    try {
      const response = await bookService.searchSeries(query);
      return response.series || [];
    } catch (error) {
      logger.error('Erreur lors de la recherche de séries:', error);
      return [];
    }
  },

  // Fonction pour créer l'affichage unifié des livres et séries
  // Fonction pour créer l'affichage unifié des livres et séries
  // SESSION 84 - PHASE B : Intégration userSeriesLibrary dans affichage  
  createUnifiedDisplay(booksList, getCategoryBadgeFromBook, userSeriesLibrary = [], readingPreferences = {}) {
    // Vérification renforcée : s'assurer que booksList est toujours un array
    if (!booksList || !Array.isArray(booksList)) {
      logger.warn('createUnifiedDisplay: booksList n\'est pas un array:', booksList);
      return [];
    }


    const seriesGroups = {};
    const standaloneBooks = [];

    // 🆕 PHASE B : Convertir séries bibliothèque en format d'affichage
    // - Vraies séries curées (SdA…) gardées même avec 1 tome en bibliothèque
    // - Doublons du même livre (Long Dimanche × N) → fiche livre
    const seriesCards = [];
    const demotedFromSeries = [];
    userSeriesLibrary.forEach((series) => {
      const volArr = Array.isArray(series.volumes) ? series.volumes : [];
      const name = series.series_name || series.name || '';
      const verdict = evaluateOwnedSeriesForDisplay(series);
      const completed = volArr.filter((v) => v.is_read).length;

      if (verdict.demote) {
        demotedFromSeries.push({
          id: series.id,
          seriesLibraryId: series.id,
          isSeriesCard: false,
          isDemotedSeries: true,
          title: name,
          author: (Array.isArray(series.authors) && series.authors[0])
            || series.author
            || verdict.curated?.data?.authors?.[0]
            || '',
          category: series.category || verdict.curated?.data?.category || 'roman',
          status: series.series_status || 'to_read',
          cover_url:
            series.cover_image_url ||
            series.cover_url ||
            verdict.curated?.data?.cover_url ||
            verdict.curated?.data?.volume_details?.[1]?.cover_url ||
            null,
          publisher: series.publisher || verdict.curated?.data?.publisher || '',
          genre: series.genre || verdict.curated?.data?.genre || '',
          // Ignorer les faux résumés Wikidata / compteurs de tomes
          description: isUsableSynopsis(series.description_fr)
            ? series.description_fr
            : (verdict.curated?.data?.description || ''),
          date_added: series.created_at,
          updated_at: series.updated_at,
          saga: '',
          total_pages: series.total_pages || null,
          current_page: series.current_page ?? null,
          rating: series.rating || 0,
          review: series.review || '',
        });
        return;
      }

      const total = verdict.totalBooks;
      // Enrichir la liste des tomes depuis le référentiel curé si pauvre
      let volumes = volArr;
      const curatedTitles = verdict.curated?.data?.volume_titles;
      if (
        curatedTitles &&
        typeof curatedTitles === 'object' &&
        verdict.distinctOwned <= 1
      ) {
        volumes = Object.entries(curatedTitles).map(([num, title]) => {
          const n = Number(num) || 0;
          const existing = volArr.find((v) => Number(v.volume_number) === n);
          return {
            volume_number: n,
            volume_title: title,
            is_read: !!existing?.is_read,
            date_read: existing?.date_read || null,
          };
        });
      }

      seriesCards.push({
        id: series.id,
        librarySeriesId: series.id,
        isSeriesCard: true,
        isOwnedSeries: true,
        name: verdict.curated?.data?.name || name,
        author:
          series.authors?.[0] ||
          series.author ||
          verdict.curated?.data?.authors?.[0] ||
          '',
        category: series.category || verdict.curated?.data?.category,
        status: series.series_status || 'to_read',
        date_added: series.created_at,
        updated_at: series.updated_at,
        completion_percentage: series.completion_percentage || 0,
        total_books: total,
        totalBooks: total,
        completedBooks: completed,
        readingBooks: 0,
        toReadBooks: Math.max(0, total - completed),
        volumes,
        volume_titles: verdict.curated?.data?.volume_titles || null,
        volume_details: verdict.curated?.data?.volume_details || null,
        seriesData: verdict.curated?.data || null,
        cover_url:
          (Array.isArray(volumes) &&
            volumes.find((v) => Number(v.volume_number) === 1)?.cover_url) ||
          verdict.curated?.data?.volume_details?.[1]?.cover_url ||
          series.cover_image_url ||
          series.cover_url ||
          verdict.curated?.data?.cover_url ||
          null,
        cover_image_url:
          (Array.isArray(volumes) &&
            volumes.find((v) => Number(v.volume_number) === 1)?.cover_url) ||
          verdict.curated?.data?.volume_details?.[1]?.cover_url ||
          series.cover_image_url ||
          series.cover_url ||
          verdict.curated?.data?.cover_url ||
          null,
        publisher: series.publisher || verdict.curated?.data?.publisher || '',
        genre: series.genre || verdict.curated?.data?.genre || '',
        title: verdict.curated?.data?.name || name,
        saga: verdict.curated?.data?.name || name,
        description:
          (isUsableSynopsis(series.description_fr) && series.description_fr) ||
          verdict.curated?.data?.description ||
          '',
        progressPercent:
          total > 0
            ? Math.round((completed / total) * 100)
            : series.completion_percentage || 0,
      });
    });


    //  Attribution unifiée recherche + bibliothèque : ordre curé → saga.
    // (Wikidata réservé à la recherche : pas d'appel réseau par livre côté bibliothèque.)
    const booksWithSeriesMarked = booksList.map(book => {
      const attr = attributeBookToSeries(book);
      if (attr) {
        return {
          ...book,
          belongsToSeries: true,
          detectedSeriesKey: attr.seriesKey,
          detectedSeriesName: attr.seriesName,
          detectionMethod: attr.method || attr.source,
          confidence: attr.confidence != null ? attr.confidence : (attr.source === 'saga' ? 100 : 90)
        };
      }
      // Livre standalone
      return {
        ...book,
        belongsToSeries: false,
        detectedSeriesKey: null,
        detectedSeriesName: null,
        detectionMethod: 'standalone',
        confidence: 0
      };
    });


    booksWithSeriesMarked.forEach(book => {
      if (book.belongsToSeries) {
        //  LIVRE APPARTENANT À UNE SÉRIE - REGROUPEMENT DANS VIGNETTE SÉRIE
        const seriesKey = book.detectedSeriesKey || book.detectedSeriesName.toLowerCase().trim();
        if (!seriesGroups[seriesKey]) {
          seriesGroups[seriesKey] = {
            id: `library-series-${seriesKey}`,
            isSeriesCard: true,
            isLibrarySeries: true,
            name: book.detectedSeriesName,
            title: book.detectedSeriesName,
            author: book.author,
            authors: [book.author], //  NOUVEAU: Stockage de tous les auteurs de la série
            category: book.category,
            books: [],
            totalBooks: 0,
            completedBooks: 0,
            readingBooks: 0,
            toReadBooks: 0,
            cover_url: Number(book.volume_number) === 1 ? book.cover_url : book.cover_url,
            progressPercent: 0,
            // SESSION 82.2 - NOUVEAUX CHAMPS : Informations de détection
            detectionMethod: book.detectionMethod,
            averageConfidence: book.confidence
          };
        }
        
        seriesGroups[seriesKey].books.push(book);
        seriesGroups[seriesKey].totalBooks += 1;

        // Couverture = tome 1 en priorité (pas un tome ultérieur trouvé en premier)
        if (book.cover_url) {
          const isTome1 = Number(book.volume_number) === 1;
          if (isTome1 || !seriesGroups[seriesKey].cover_url) {
            seriesGroups[seriesKey].cover_url = book.cover_url;
          }
        }
        
        //  NOUVEAU: Ajouter l'auteur à la liste si pas déjà présent
        if (book.author && !seriesGroups[seriesKey].authors.includes(book.author)) {
          seriesGroups[seriesKey].authors.push(book.author);
        }
        
        // SESSION 82.2 - Mise à jour confiance moyenne
        const currentBooks = seriesGroups[seriesKey].books;
        const totalConfidence = currentBooks.reduce((sum, b) => sum + (b.confidence || 0), 0);
        seriesGroups[seriesKey].averageConfidence = Math.round(totalConfidence / currentBooks.length);
        
        // Compter les statuts
        switch (book.status) {
          case 'completed':
            seriesGroups[seriesKey].completedBooks += 1;
            break;
          case 'reading':
            seriesGroups[seriesKey].readingBooks += 1;
            break;
          case 'to_read':
            seriesGroups[seriesKey].toReadBooks += 1;
            break;
        }
        
        // Calculer le pourcentage de progression
        seriesGroups[seriesKey].progressPercent = Math.round(
          (seriesGroups[seriesKey].completedBooks / seriesGroups[seriesKey].totalBooks) * 100
        );
        
        // MODIFICATION ORGANISATIONNELLE : Déterminer le statut de la série
        // Logique : Si au moins un livre est "en cours" → EN COURS
        //          Sinon, si tous les livres sont "terminés" → TERMINÉ  
        //          Sinon → À LIRE
        if (seriesGroups[seriesKey].readingBooks > 0) {
          seriesGroups[seriesKey].status = 'reading';
        } else if (seriesGroups[seriesKey].completedBooks === seriesGroups[seriesKey].totalBooks) {
          seriesGroups[seriesKey].status = 'completed';
        } else {
          seriesGroups[seriesKey].status = 'to_read';
        }
        
        
      } else {
        standaloneBooks.push(book);
      }
    });

    // Groupes à 1 seul livre → rester en livre individuel (évite vignettes série fantômes)
    const detectedSeriesCards = [];
    Object.values(seriesGroups).forEach((group) => {
      if ((group.totalBooks || 0) <= 1) {
        if (group.books?.[0]) {
          standaloneBooks.push({
            ...group.books[0],
            belongsToSeries: false,
            detectedSeriesKey: null,
            detectedSeriesName: null,
          });
        }
        return;
      }
      detectedSeriesCards.push(group);
    });
    detectedSeriesCards.sort((a, b) => b.totalBooks - a.totalBooks);

    // Éviter doublons entre livres réels et séries rétrogradées
    // (ex. « The Old Man and the Sea » + série « le vieil homme et la mer »)
    demotedFromSeries.forEach((demoted) => {
      const already = standaloneBooks.some((b) => isSameWork(b, demoted));
      if (already) return;
      standaloneBooks.push(demoted);
    });
    
    // MODIFICATION ORGANISATIONNELLE : Tri des livres standalone par statut
    // Ordre prioritaire : EN COURS → À LIRE → TERMINÉ
    const getStatusPriority = (status) => {
      switch (status) {
        case 'reading':    return 1; // EN COURS - Priorité maximale
        case 'to_read':    return 2; // À LIRE - Priorité moyenne
        case 'completed':  return 3; // TERMINÉ - Priorité minimale
        default:           return 4; // Statut inconnu - En dernier
      }
    };
    
    // Tri des livres standalone par statut puis par date d'ajout
    const sortedStandaloneBooks = standaloneBooks.sort((a, b) => {
      const statusPriorityA = getStatusPriority(a.status);
      const statusPriorityB = getStatusPriority(b.status);
      
      // Si les statuts sont différents, trier par priorité de statut
      if (statusPriorityA !== statusPriorityB) {
        return statusPriorityA - statusPriorityB;
      }
      
      // Si même statut, trier par date d'ajout (plus récent d'abord)
      const dateA = new Date(a.date_added || a.updated_at || 0);
      const dateB = new Date(b.date_added || b.updated_at || 0);
      return dateB - dateA;
    });

    // 🆕 Enrichir la progression avec reading-preferences (tomes lus dans le modal)
    const getRefVolumes = (seriesName) => {
      try {
        const { EXTENDED_SERIES_DATABASE } = require('../../utils/seriesCatalogCompleteness');
        const sn = (seriesName || '').toLowerCase();
        for (const category of Object.values(EXTENDED_SERIES_DATABASE)) {
          for (const s of Object.values(category)) {
            if (s.name?.toLowerCase() === sn || s.variations?.some(v => v?.toLowerCase() === sn)) {
              return s.volumes;
            }
          }
        }
      } catch (e) {}
      return null;
    };
    const applyReadingPreferences = (cards) => cards.map((card) => {
      const seriesName = card.name || card.title || '';
      const readTomes = readingPreferences[seriesName] ?? readingPreferences[seriesName?.trim()];
      const merged = new Set();
      if (Array.isArray(readTomes)) {
        readTomes.forEach((n) => {
          const num = Number(n);
          if (num > 0) merged.add(num);
        });
      }
      (card.volumes || []).forEach((v) => {
        if (v?.is_read) {
          const num = Number(v.volume_number);
          if (num > 0) merged.add(num);
        }
      });
      booksList.forEach((book) => {
        if (!isCompletedStatus(book.status)) return;
        const attr = attributeBookToSeries(book);
        if (!attr) return;
        if ((attr.seriesName || '').toLowerCase().trim() !== seriesName.toLowerCase().trim()) return;
        const num = Number(volumeNumberForBook(book, attr) || 1);
        if (num > 0) merged.add(num);
      });
      const refVolumes = getRefVolumes(seriesName) || card.totalBooks || card.total_books;
      const volumes = (card.volumes || []).map((v) => ({
        ...v,
        is_read: !!v.is_read || merged.has(Number(v.volume_number)),
      }));
      const completed = merged.size;
      const total = Number(refVolumes) || card.totalBooks || volumes.length || 0;
      return {
        ...card,
        volumes,
        completedBooks: completed,
        totalBooks: total,
        total_books: total,
        progressPercent: total ? Math.round((completed / total) * 100) : card.progressPercent || 0,
        toReadBooks: Math.max(0, total - completed),
      };
    });

    // Combiner + dédoublonner : garder la carte avec le plus de tomes
    // (évite qu'une série owned mal remplie écrase une détection correcte)
    const rawSeriesCards = [...seriesCards, ...detectedSeriesCards];
    const bestByName = new Map();
    rawSeriesCards.forEach((card) => {
      const key = (card.name || card.title || '').toLowerCase().trim();
      if (!key) return;
      const prev = bestByName.get(key);
      const score = (c) =>
        (Number(c.totalBooks) || 0) * 10 + (c.isOwnedSeries ? 1 : 0) + (c.books?.length || 0);
      if (!prev || score(card) > score(prev)) {
        bestByName.set(key, card);
      }
    });
    const dedupedSeriesCards = Array.from(bestByName.values());

    const allSeriesCards = applyReadingPreferences(dedupedSeriesCards).sort((a, b) => {
      if (a.isOwnedSeries && !b.isOwnedSeries) return -1;
      if (!a.isOwnedSeries && b.isOwnedSeries) return 1;
      const dateA = new Date(a.updated_at || a.date_added || 0);
      const dateB = new Date(b.updated_at || b.date_added || 0);
      return dateB - dateA;
    });

    const seriesNameSet = new Set(
      allSeriesCards.map((c) => (c.name || c.title || '').toLowerCase().trim()).filter(Boolean)
    );
    const withoutSeriesDuplicates = sortedStandaloneBooks.filter((b) => {
      const t = (b.title || b.name || '').toLowerCase().trim();
      return !t || !seriesNameSet.has(t);
    });

    return [...allSeriesCards, ...withoutSeriesDuplicates];
  },

  // Fonction pour gérer le clic sur un livre
  handleBookClick(book, setSelectedBook, setShowBookModal) {
    setSelectedBook(book);
    setShowBookModal(true);
  },

  // Fonction pour gérer le clic sur un item (livre ou série)
  async handleItemClick(item, actions) {
    const { setSelectedSeries, setShowSeriesModal, setSelectedBook, setShowBookModal } = actions;

    if (item.isSeriesCard && item.isLocalCatalogCard) {
      await openLocalCatalogSeriesModal(item, setSelectedSeries, setShowSeriesModal);
      return;
    }

    if (item.isSeriesCard && item.wikidata_qid && item.isStaticWikidataCard) {
      await openStaticWikidataSeriesModal(item, setSelectedSeries, setShowSeriesModal);
      return;
    }

    if (item.isSeriesCard) {
      setSelectedSeries(item);
      setShowSeriesModal(true);
    } else {
      setSelectedBook(item);
      setShowBookModal(true);
    }
  },

  // Fonction pour mettre à jour un livre
  async handleUpdateBook(bookId, bookData, actions) {
    const { setSelectedBook, loadBooks, loadStats } = actions;
    
    try {
      const updatedBook = await bookService.updateBook(bookId, bookData);
      setSelectedBook(updatedBook);
      
      // Recharger les données
      await loadBooks();
      await loadStats();
      
      if (bookData.category) {
        const categoryLabels = { roman: 'Romans', bd: 'Romans Graphiques', manga: 'Mangas' };
        toast.success(`Livre déplacé vers : ${categoryLabels[bookData.category] || bookData.category}`);
      } else if (updatedBook?._pendingSync) {
        toast.success('Modification enregistrée — en attente de synchronisation');
      } else {
        toast.success('Livre mis à jour avec succès !');
      }
    } catch (error) {
      logger.error('Erreur lors de la mise à jour du livre:', error);
      toast.error('Erreur lors de la mise à jour du livre');
      throw error; // propager pour que les appelants gèrent l'état (ex. isLoading)
    }
  },

  // Fonction pour ajouter un livre à la bibliothèque
  async addBook(bookData) {
    try {
      const result = await bookService.createBook(bookData);
      toast.success(
        result?._pendingSync
          ? `"${bookData.title || 'Livre'}" ajouté — en attente de synchronisation`
          : `"${bookData.title || 'Livre'}" ajouté à la bibliothèque !`
      );
      // Précharge le résumé FR immédiatement (ne bloque pas l'UI)
      const newId = result?.id || result?.book?.id;
      const desc = bookData?.description || result?.description || '';
      if (newId && !result?._pendingSync && (!isUsableSynopsis(desc) || looksEnglish(desc))) {
        const token = getToken();
        fetch(`${API_BASE_URL}/api/books/${newId}/synopsis?persist=true`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        }).catch(() => {});
      }
      return result;
    } catch (error) {
      logger.error('Erreur lors de l\'ajout du livre:', error);
      toast.error('Impossible d\'ajouter le livre. Réessaie dans un instant.');
      throw error;
    }
  },

  // Fonction pour supprimer un livre
  async handleDeleteBook(bookId, actions) {
    const { setSelectedBook, setShowBookModal, loadBooks, loadStats } = actions;
    
    await bookService.deleteBook(bookId);
    setSelectedBook(null);
    setShowBookModal(false);
    
    await loadBooks();
    await loadStats();
    
    toast.success('Livre retiré de ta bibliothèque !');
  }
};

export default BookActions;
