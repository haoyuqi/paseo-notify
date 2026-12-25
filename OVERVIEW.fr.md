Transformez Paseo en canal de notifications push privé et en point d’entrée de diagnostic IA pour vos serveurs : **aucun service push tiers, aucun port public et aucun déclenchement automatique d’Agent**.

- **Envoyez vos alertes depuis n’importe quel service via un point de terminaison HTTP privé** : Acheminez les alertes de tâches cron, scripts de sauvegarde, conteneurs Docker, pipelines CI et webhooks internes directement vers votre téléphone et votre ordinateur associés grâce à une simple requête JSON.
- **Lancer une enquête avec un Agent à partir d’une alerte** : Pour les alertes compatibles, sélectionnez **Démarrer la conversation** sous le message, puis confirmez pour transmettre à l’Agent l’événement et les consignes configurées. Pour reprendre la même discussion sur mobile ou ordinateur, choisissez **Ouvrir la conversation** dans les détails.

## Fonctionnalités clés

- **Boîte de réception synchronisée dans l’application** : Accédez à **Paseo Notify** depuis la barre latérale (avec un badge de non-lus en temps réel qui passe au rouge en présence d’alertes `critical` non lues) ou depuis le Centre de commandes sur ordinateur. Filtrez par état de lecture (`Non lues` / `Toutes`), source, gravité (`critical`, `error`, `warning`, `info`) et recherche dans le titre ou le corps. Sur grand écran, la liste et les détails s’affichent côte à côte. Sur mobile, vous passez de l’un à l’autre. Une fois les détails chargés, l’alerte est marquée comme lue et garde sa place dans la vue Non lues en cours. Si l’ouverture d’une notification système échoue hors ligne ou lors d’une reconnexion, l’alerte reste non lue dans la boîte de réception et se recharge automatiquement dès le retour en ligne. Dans la vue détaillée, Paseo affiche par défaut le corps de la notification au format Markdown.
- **Trois modes de livraison** : Push standard (titre + résumé de 120 caractères), mode sensible (`sensitive: true`, aperçu générique dans la notification système et aperçu masqué dans la liste ; ouvrez les détails pour lire le texte complet) et mode silencieux (`silent: true`, uniquement dans la boîte de réception sans réveiller votre téléphone).
- **JSON minimal ou mappage de webhooks sans code** : Envoyez `{ "title": "...", "body": "..." }` avec des valeurs par défaut côté serveur, ou mappez de façon déclarative des charges utiles de webhooks tiers (Alertmanager, Grafana, Uptime Kuma, etc.) par appelant sans code d’adaptation.
- **Pièces jointes hébergées sur l’hôte** : Joignez jusqu’à 2 fichiers PNG, JPEG ou PDF (4 Mio max chacun), filtrés par type MIME par appelant. Les fichiers restent sur votre hôte ; les PDF sont vérifiés avant enregistrement, repliés par défaut et rendus page par page à la demande sur mobile et ordinateur sans jamais envoyer les fichiers PDF bruts aux clients.

## Configuration

1. Créez un répertoire `paseo-notify/` réservé au propriétaire dans le répertoire personnel du daemon Paseo avec `config.json` (`schemaVersion: 2`) et un fichier par appelant dans `callers/<callerId>.json`.
2. Stockez uniquement les empreintes SHA-256 des jetons d’appelant (`pn_<keyId>.<secret>`), ainsi que les politiques par appelant (`allowedSources`, `maxSeverity`, `allowedAttachmentTypes`, `requireSensitive`, `allowSilentCritical`, `conversation`), les valeurs par défaut et un éventuel `defaults.prompt` côté serveur.
3. Soumettez du JSON au point de terminaison HTTP privé (`127.0.0.1:6766` par défaut, ou une adresse IP privée/LAN/Tailscale configurée ; les liaisons publiques ou génériques sont refusées).

Consultez le README du dépôt et `examples/` pour des exemples de configuration, les commandes de génération de jetons et la migration depuis v0.1.x.

## Gestion des données et limites

- **Les données restent sur votre hôte** : Les corps complets des événements, les balises, les pièces jointes et l’état SQLite restent sur l’hôte du daemon (conservés 30 jours par défaut via `retentionDays`). Les notifications push standard n’envoient que le titre et un résumé de 120 caractères (`sensitive: true` les remplace par un aperçu générique). Le contenu d’un événement n’est transmis à un fournisseur de modèle qu’après votre confirmation explicite pour démarrer une conversation Agent.
- **Transport privé** : Le serveur HTTP sert du HTTP/1.1 en clair uniquement sur des interfaces privées. Utilisez la boucle locale avec transfert SSH ou un proxy TLS local, ou liez une IP privée sur un réseau chiffré indépendamment comme Tailscale.
- **Portée de daemon personnel** : Conçu pour un daemon Paseo personnel (`>= 0.20.3`). Les jetons d’appelant isolent les émetteurs HTTP ; tout client associé au même daemon peut consulter les notifications de la boîte de réception.
