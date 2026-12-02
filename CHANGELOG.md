# Historique des versions

## 1.2.0
- Carte de chaleur (bouton « Chaleur » sur la carte, vues semaine / mois / année) : nombre de jours de passage par zone, légende, choix mémorisé.
- Traces interrompues aux trous de positions (téléphone éteint, tunnel, avion), portion inconnue en pointillés.
- Mobile : la barre d'outils ne déborde plus (boutons « Données » et « GPX » en icônes sur petit écran).
- Le cache des statistiques est recalculé automatiquement (format des traces modifié).

## 1.1.0
- Fenêtre « Données » dans le panneau : taille de la base, positions par personne, estimation annuelle.
- Suppression de l'historique antérieur à une date (panneau et service `deplacements.purge_before`), avec aperçu et confirmation.
- Compactage automatique de la base après une suppression manuelle (l'espace disque est réellement libéré).
- Icône de l'intégration (dossier `brand/`, Home Assistant 2026.3+).
- « 1er » pour le premier jour du mois dans les dates.

## 1.0.0
- Première version : enregistrement des positions, panneau jour / semaine / mois / année, capteur de distance du jour, export GPX, import de l'historique.
