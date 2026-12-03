# Déplacements — intégration Home Assistant

Enregistre en continu les positions d'une ou plusieurs personnes (`person.*`) ou traceurs (`device_tracker.*`) et les affiche dans un panneau **Déplacements** de la barre latérale : carte, statistiques et lieux fréquentés, **par jour, semaine, mois et année**.

![Vue jour](docs/jour.png)

| Carte de chaleur (année) | Mobile, mode sombre |
|---|---|
| ![Carte de chaleur](docs/chaleur.png) | ![Mobile](docs/mobile_mois_sombre.png) |

## Fonctionnalités

- **Enregistrement permanent** dans une base dédiée (`/config/deplacements.db`), indépendante de l'historique de Home Assistant (qui est purgé au bout de 10 jours par défaut).
- **Import automatique** à l'installation de l'historique encore disponible dans le recorder.
- **Vue jour** : trace complète, distance, temps en déplacement, distance par heure, chronologie arrêts/trajets (arrêts nommés d'après vos zones HA).
- **Vues semaine / mois / année** : distance par jour ou par mois, calendrier annuel cliquable, toutes les traces sur la carte, lieux les plus fréquentés (temps passé, nombre de visites), record, jours actifs.
- **Carte de chaleur** (bouton « Chaleur » sur la carte, vues semaine / mois / année) : les zones et trajets les plus fréquentés, mesurés en **nombre de jours de passage** — indépendant du nombre de positions envoyées par le téléphone. Trois styles au choix dans la légende (mémorisé sur l'appareil) : **Traces** (les rues empruntées, plus vives quand vous y passez souvent), **Grille** (hexagones) et **Taches** (densité classique).
- **Trous de positions** (téléphone éteint, tunnel, avion) : la trace est interrompue et la portion inconnue dessinée en pointillés ; elle est ignorée par la carte de chaleur.
- **Fonds de carte** : OpenStreetMap, Plan IGN, photos aériennes IGN (sans clé d'API). Mode sombre suivi automatiquement.
- **Export GPX** de n'importe quelle période (une trace par jour).
- **Fenêtre « Données »** : taille de la base, nombre de positions par personne, estimation du volume annuel, et **suppression de l'historique antérieur à une date** (aperçu du nombre de positions, confirmation, puis compactage pour libérer l'espace disque).
- **Capteur** `sensor.distance_aujourd_hui_<nom>` (km, remis à zéro à minuit, compatible statistiques long terme).
- **Filtrage** : précision GPS minimale, bruit GPS à l'arrêt, sauts GPS aberrants.
- **Confidentialité** : un administrateur voit toutes les personnes suivies ; un utilisateur non administrateur ne voit que **sa propre** entité `person`.

## Prérequis

- Home Assistant **2025.1** ou plus récent (testé sur 2025.1, 2026.2 et 2026.10).
- Une source de position : en général l'application **Home Assistant Companion** sur le téléphone, avec la localisation autorisée « Toujours » et l'appareil associé à la personne (Paramètres → Personnes).

## Installation

### Depuis le Marketplace (Home Assistant 2026.11 ou plus récent) — recommandé

1. **Paramètres → Marketplace → Ajouter depuis un lien** (en haut à droite).
2. Coller l'adresse du dépôt GitHub : `https://github.com/MaxRadium/ha-deplacements`.
3. Installer **Déplacements**, puis redémarrer Home Assistant (une réparation le propose dans Paramètres → Système → Réparations).
4. **Paramètres → Appareils et services → Ajouter une intégration → Déplacements**, choisir les personnes à suivre.

Le Marketplace crée ensuite une entité de mise à jour : les nouvelles versions apparaissent comme les autres mises à jour de Home Assistant. Après une mise à jour, redémarrez Home Assistant puis rechargez la page (sur l'application mobile : fermez-la et rouvrez-la) ; un bandeau dans le panneau le rappelle si l'ancienne version est encore active. Avec une version plus ancienne de Home Assistant, HACS fonctionne de la même façon (⋮ → Dépôts personnalisés → catégorie *Intégration*).

### Manuelle

1. Copier le dossier `custom_components/deplacements` dans `/config/custom_components/` (Samba, Studio Code Server, SSH…).
2. Redémarrer Home Assistant, puis ajouter l'intégration comme ci-dessus.

Depuis un téléphone, avec l'app **Studio Code Server** : téléverser l'archive d'installation (qui contient directement `custom_components/deplacements`) à la racine de `/config` (appui long dans l'explorateur → *Upload…*), puis dans un terminal :

```bash
cd /config && unzip -o deplacements-installation-*.zip
```

## Réglages

Modifiables à tout moment via **Configurer** sur l'intégration (les statistiques sont recalculées automatiquement).

| Réglage | Défaut | Rôle |
|---|---|---|
| Personnes / traceurs | toutes les `person` | Entités dont la position est enregistrée |
| Précision GPS maximale | 100 m | Les positions moins précises sont ignorées dans les calculs (mais conservées) |
| Distance minimale entre deux points | 10 m | Évite d'enregistrer le même endroit en boucle (une position identique est quand même gardée si elle arrive 5 min ou plus après la précédente) |
| Rayon d'un arrêt | 100 m | Rester dans ce rayon… |
| Durée minimale d'un arrêt | 10 min | …au moins ce temps = un arrêt |
| Durée de conservation | 0 (illimitée) | Suppression automatique des positions plus anciennes |

**Astuce** : créez des zones (Paramètres → Zones) pour vos lieux habituels (travail, école, salle de sport…). Les arrêts et les lieux fréquentés prennent alors leur nom ; sinon ils s'affichent avec leurs coordonnées.

## Services

| Service | Effet |
|---|---|
| `deplacements.import_history` | Réimporte les positions présentes dans l'historique HA (sans doublons). Options : entités, nombre de jours. |
| `deplacements.delete_data` | Supprime définitivement les positions entre deux dates incluses. |
| `deplacements.purge_before` | Supprime définitivement les positions antérieures à une date (ce jour est conservé). Options : entités. |

Les services de suppression compactent ensuite la base (`VACUUM`) pour rendre l'espace au disque, et renvoient le nombre de positions supprimées et la taille de la base avant/après. Ils sont réservés aux administrateurs, comme la suppression depuis le panneau.

## Fonctionnement

- **Carte de chaleur** : une journée compte au plus une fois en un même endroit, même si vous y repassez plusieurs fois ou si le téléphone envoie beaucoup de positions. Échelle de couleur logarithmique.
  - *Traces* : chaque journée est tracée en un seul trait et ajoute 1 aux pixels qu'elle touche ; la couleur est relative au maximum **de la vue affichée** (elle s'adapte quand on zoome). Traces simplifiées à 10 m (15 m pour une année).
  - *Grille* : les traces sont découpées en cellules (20 m pour une semaine, 30 m pour un mois, 40 m pour une année) ; chaque hexagone prend le plus grand nombre de jours des cellules qu'il contient.
  - *Taches* : densité additive des mêmes cellules, sans échelle en jours.
- Chaque changement de position de l'entité suivie est enregistré (horodatage, latitude, longitude, précision, altitude, vitesse, état).
- **Distance** : somme des segments entre positions, en ignorant les mouvements plus petits que la précision GPS (bruit à l'arrêt) et les sauts aberrants (aller-retour éclair vers un point lointain). Un vrai trajet rapide (train, avion) est conservé.
- **Temps en déplacement** : segments parcourus à plus de 1,8 km/h. C'est une estimation qui dépend de la fréquence des positions envoyées par le téléphone.
- **Arrêts** : regroupement des positions dans un rayon donné pendant une durée minimale. Un séjour coupé par minuit compte pour une seule visite.
- Les journées terminées sont mises en cache dans la base (préchauffé au démarrage) : une année complète s'affiche en moins d'une seconde sur un PC, un peu plus sur un Raspberry Pi. Le cache est recalculé si les réglages changent.
- Les heures et les journées suivent le fuseau horaire de Home Assistant.

## Limites à connaître

- La précision dépend entièrement de la fréquence de mise à jour de la position par l'application mobile (réglages de localisation du téléphone, économie de batterie).
- Les tuiles de carte sont chargées depuis OpenStreetMap ou la Géoplateforme IGN : la carte demande un accès Internet depuis le navigateur. Vos positions, elles, ne quittent jamais Home Assistant.
- La base `deplacements.db` est incluse dans les sauvegardes de Home Assistant.

## Espace disque

Mesuré sur une année simulée : environ **109 octets par position** (index compris), plus 1,5 à 2 Mo par an de cache de statistiques.

| Rythme des positions | Par personne et par an |
|---|---|
| ~100 par jour | ≈ 5 Mo |
| ~300 par jour | ≈ 13,5 Mo |
| ~600 par jour (suivi très dense) | ≈ 26 Mo |

Le rythme réel dépend du téléphone : la fenêtre **Données** du panneau l'affiche, avec une estimation du volume annuel. Pour limiter la taille : réglage *Durée de conservation* (suppression automatique) ou suppression ponctuelle de l'historique antérieur à une date.

## Tests (développement)

```bash
pip install pytest-homeassistant-custom-component
pytest            # 25 tests : calculs, carte de chaleur, config flow, websocket, capteur, GPX, import, purge, droits
```

## Licences

Leaflet 1.9.4 (BSD 2-Clause) est embarqué dans `frontend/leaflet/` avec sa licence. Fonds de carte : © contributeurs OpenStreetMap (ODbL), © IGN (Licence Ouverte).
