# Historique des versions

## 1.3.0
- Carte de chaleur : trois styles au choix dans la légende, mémorisé sur l'appareil.
  - **Traces** (par défaut) : les rues empruntées, plus vives là où vous passez souvent.
  - **Grille** : hexagones colorés selon le nombre de jours de passage.
  - **Taches** : densité de passage, façon carte de chaleur classique.
- Changer de style ne recentre pas la carte.
- Correctif : après une mise à jour, les trajets des vues semaine / mois / année ne s'affichaient plus si l'application gardait l'ancien panneau en mémoire. Le panneau et le serveur acceptent désormais les deux formats de traces, chaque version du panneau porte un nom distinct (Home Assistant charge bien le nouveau code), et un bandeau indique quoi faire en cas de décalage (recharger la page ou redémarrer Home Assistant).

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
