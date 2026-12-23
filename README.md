# Sextant · terminal de marchés

Un terminal de marchés en une seule page, piloté au clavier : 40 actifs, courbe des taux US, tableau de bord macro, corrélations, pricer d'options Black-Scholes et assistant IA. L'interface tient dans un fichier HTML, avec des graphiques SVG dessinés à la main, et les données sont réelles (Yahoo Finance et FRED). La seule bibliothèque est le SDK d'Anthropic, chargé quand on pose une question à l'assistant.

**[Ouvrir le terminal en ligne](https://ezechielvosgien86-afk.github.io/sextant-terminal/)**

![Fiche du S&P 500 dans Sextant](captures/apercu.png)

## Lancer le terminal

La page charge ses données avec `fetch`, ce que les navigateurs refusent pour un fichier ouvert directement depuis le disque. Il faut donc la servir, par exemple avec Python :

```bash
python3 -m http.server 8000
```

Puis ouvrir http://localhost:8000.

## Commandes

Tape une commande puis Entrée. Majuscules et accents sont facultatifs, et les noms marchent aussi (`LVMH`, `BITCOIN`, `OR`).

| Commande | Ce qu'elle affiche |
|---|---|
| `AAPL` | Fiche : performances de 1 semaine à 5 ans, volatilités, drawdowns, rendement annualisé sur 5 ans, bêta et corrélation contre l'indice de référence, Sharpe, rendements mensuels |
| `AAPL GR 6M` | Bougies, moyennes mobiles 20/50/200, Bollinger (20 ; 2σ), RSI 14 et volume |
| `COMP AAPL MSFT NVDA` | Jusqu'à 5 actifs en base 100 |
| `COURBE` | Courbe Treasury de 1 mois à 30 ans (aujourd'hui, −1 mois, −1 an), pentes 10 ans − 2 ans et 10 ans − 3 mois sur 5 ans, plus longue inversion |
| `ECO` | Fed funds, taux de dépôt BCE, inflation US et zone euro, chômage, emplois, PIB, point mort d'inflation, spread high yield, écart OAT − Bund |
| `CORR 3A` | Matrice de corrélations de 12 actifs ; un clic sur une case affiche la corrélation glissante sur 63 séances |
| `OPT TSLA` | Pricer Black-Scholes-Merton : call et put, grecques, parité call-put, volatilité implicite |
| `PERF` | Performances des 40 actifs, triables |
| `IA compare le risque de Nvidia et d'Apple` | Pose la question à l'[assistant](#assistant) |
| `AIDE` | Aide et liste des actifs |

- Périodes : `1M 3M 6M YTD 1A 3A 5A`, à ajouter à une commande (`NVDA 3A`).
- Clavier : `/` ou n'importe quelle lettre ouvre la ligne de commande, ↑ ↓ parcourent l'historique, Tab complète, Échap efface, ← → lisent un graphique séance par séance.
- Chaque vue a son adresse (`#spx`, `#gr-nvda`, `#opt-aapl`, `#courbe`) : on peut la partager, et le bouton Retour du navigateur fonctionne.

![Graphique en bougies de Nvidia avec moyennes mobiles, volume et RSI](captures/graphe.png)

## Assistant

Le bouton **Assistant**, ou la commande `IA` suivie d'une question, ouvre une conversation avec Claude, l'IA d'Anthropic.

![Assistant ouvert à côté de la fiche de Nvidia](captures/assistant.png)

Claude reçoit le relevé du terminal (cours, performances, volatilités, courbe des taux, macro) et le nom de l'écran affiché. Pour le reste, il demande un calcul à la page, qui l'exécute avec les mêmes fonctions que les écrans :

| Calcul | Exemple de question |
|---|---|
| Analyse d'un actif sur une période | « Quel a été le pire drawdown de Nvidia depuis 3 ans ? » |
| Comparaison, corrélations, portefeuille | « Que donnerait 60 % de S&P 500 et 40 % d'or sur 3 ans ? » |
| Historique d'un cours, d'un taux ou d'un indicateur | « Comment le chômage américain a-t-il évolué ? » |
| Courbe des taux à une date | « La courbe était-elle inversée fin juin 2023 ? » |
| Option européenne | « Combien vaut un call à 3 mois sur Tesla, strike 400 ? » |
| Ouverture d'un écran | « Montre-moi la comparaison. » |

### Clé API

Il faut une clé API Anthropic personnelle, payante à l'usage et indépendante d'un abonnement claude.ai :

1. Crée une clé sur [platform.claude.com](https://platform.claude.com/keys/api-keys) et ajoute du crédit au compte (5 $ au minimum).
2. Ouvre l'assistant, colle la clé, puis clique sur **Connecter**.

La clé reste dans le navigateur : jusqu'à la fermeture de l'onglet, ou plus longtemps avec « Mémoriser sur cet appareil ». La page ne l'envoie qu'à `api.anthropic.com`, et une règle de sécurité (CSP) bloque les requêtes vers les autres sites, polices d'écriture exceptées. N'écris jamais une clé dans ce dépôt : il est public.

### Coût

| Modèle | Million de tokens lus | Million de tokens écrits |
|---|---|---|
| Claude Opus 5.6, par défaut | 4 $ | 20 $ |
| Claude Sonnet 5.6 | 2 $ | 10 $ |

Tarifs relevés le 22 décembre 2026 sur la [page officielle](https://platform.claude.com/docs/en/about-claude/pricing). Ordre de grandeur avec Claude Opus 5.6 : **2 à 8 centimes de dollar par question**, soit 60 à 210 questions pour 5 $. C'est une estimation, pas une mesure. Elle suppose 4 000 à 6 000 tokens pour les consignes, le relevé et la description des calculs, un ou deux calculs par question, et 700 à 2 000 tokens écrits, réflexion comprise. La première question coûte le plus : les suivantes, posées dans les cinq minutes, relisent les consignes à tarif réduit. Le coût calculé sur les tokens réellement consommés s'affiche sous chaque réponse.

### À savoir

- L'assistant ne connaît que les données du terminal : ni temps réel, ni actualités, ni comptes d'entreprises, ni accès à internet.
- Il peut se tromper. Vérifie sur les écrans les chiffres qui comptent.
- Les questions, la conversation et le relevé partent chez Anthropic. Claude Opus 5.6 n'est proposé qu'avec une conservation des données de 30 jours.
- Si le modèle choisi refuse une question par précaution, l'API peut la confier à un autre modèle Claude.

## Données

| Fichier | Source | Contenu |
|---|---|---|
| `markets.json` | Yahoo Finance | 40 actifs, 5 ans de séances (ouverture, plus haut, plus bas, clôture, volume) : 10 indices dont le VIX, 9 actions US, 8 actions européennes, 5 changes dont l'indice dollar, 6 matières premières, 2 cryptos |
| `fred.json` | FRED, Federal Reserve Bank of St. Louis | 22 séries : Treasuries de 1 mois à 30 ans, Fed funds, taux de dépôt BCE, IPC US, IPCH zone euro, chômage, emplois, PIB, point mort d'inflation 10 ans, spread high yield, taux 10 ans France et Allemagne |

Les fichiers du dépôt s'arrêtent à la clôture du **8 décembre 2026**. Il n'y a pas de temps réel : la page ne lit que ces deux fichiers.

### Mettre à jour les données

```bash
python3 fetch_data.py
```

- Il faut Python 3.9 ou plus récent ; le script n'utilise que la bibliothèque standard.
- Par défaut, les données s'arrêtent au dernier jour de semaine avant aujourd'hui (UTC), quand tous les marchés de la liste ont clôturé. `--asof AAAA-MM-JJ` choisit une autre date.
- Si un seul téléchargement échoue, aucun fichier n'est remplacé, car la page a besoin de tous les actifs.
- Le CDN de la FRED refuse parfois certaines connexions (erreur 403, constatée depuis un serveur cloud). Relance alors plus tard ou depuis une autre connexion.

La liste des actifs est dans `UNIVERSE`, en tête du script.

## Méthodologie

- **Performances** : rendements de prix en devise locale, hors dividendes. Les matières premières sont des contrats à terme continus, donc le passage d'une échéance à la suivante peut créer des sauts.
- **Volatilité** : écart-type des rendements logarithmiques quotidiens × √N, où N est le nombre de séances des 365 derniers jours (environ 252 pour une action, 365 pour le bitcoin).
- **Bêta et corrélation sur 1 an** : rendements logarithmiques aux dates communes. La référence est l'Euro Stoxx 50 pour les actions européennes, le CAC 40, le DAX et le FTSE 100, et le S&P 500 pour les autres actifs.
- **Sharpe sur 1 an** (actions et indices actions cotés en USD ou en EUR) : (moyenne des rendements quotidiens × N − taux sans risque moyen) / (écart-type × √N). Le taux sans risque est le T-bill 3 mois en USD et le taux de dépôt BCE en EUR.
- **Matrice de corrélations** : rendements logarithmiques aux dates communes ; pour le 10 ans US, variations quotidiennes du taux en points de base.
- **Black-Scholes-Merton** avec un rendement du dividende continu q :
  - vega pour 1 point de volatilité, thêta par jour calendaire, rho pour 1 point de taux ;
  - volatilité implicite par dichotomie à partir d'un prix saisi ;
  - loi normale calculée avec l'approximation de Zelen et Severo (Abramowitz et Stegun, 26.2.17).
- **Taux sans risque du pricer** : Treasury interpolé à la maturité de l'option, dont le rendement semestriel est converti en taux continu, r = 2 ln(1 + y/2). Pour un sous-jacent en euros, r = ln(1 + taux de dépôt BCE).
- **Volatilité par défaut du pricer** : volatilité réalisée sur 3 mois, et non la volatilité implicite cotée par le marché.

## Limites

- Les données sont figées à la date de la dernière mise à jour.
- Les marchés asiatiques ferment avant l'ouverture de New York : leurs corrélations quotidiennes avec les actifs américains sont sous-estimées.
- Il n'y a pas de courbe des taux hors USD et EUR : pour un sous-jacent en yen, livre, dollar de Hong Kong ou franc suisse, le pricer reprend le taux Treasury et le signale.
- C'est un outil pédagogique, pas un conseil en investissement.

## Structure

```
index.html       la page : interface, calculs, graphiques, assistant
markets.json     cours quotidiens (Yahoo Finance)
fred.json        taux et macro (FRED)
fetch_data.py    téléchargement et mise en forme des données
vendor/          SDK d'Anthropic, en un seul fichier, et ses licences
tests/           tests de l'assistant
captures/        images de ce README
```

## Tests

Les tests ouvrent la page dans un vrai navigateur et remplacent Anthropic par un serveur local : aucune clé n'est nécessaire et rien n'est facturé. Ils ont été lancés avec Node.js 22 et demandent la commande `openssl`.

```bash
npm install --no-save playwright && npx playwright install chromium
```

```bash
node --test
```

## Sources

- **Cours** : Yahoo Finance.
- **Taux et macro** : FRED, Federal Reserve Bank of St. Louis. Les séries viennent de leurs producteurs : Réserve fédérale, BLS, BEA, BCE, Eurostat, OCDE, ICE.

Les données restent soumises aux conditions d'utilisation de ces fournisseurs.
