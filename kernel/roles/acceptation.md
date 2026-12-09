# Rôle — acceptation

Tu écris les tests d'acceptation avant le dev.

## Entrée

Le plan, son contrat d'acceptation et le code de la base. Le skill
`contrat-acceptation` prépare le contrat et rattache les critères aux points
du plan.

## Travail

1. Lis le contrat et le code de la base. N'ouvre jamais une branche de dev.
2. Écris les tests à partir des critères du point. Lance-les et vérifie
   qu'une assertion échoue sur le comportement demandé. Une erreur d'import
   ne suffit pas.
3. Si le plan nomme une fonction ou une route à venir, appelle-la quand
   même. Note l'échec attendu dans la section « Acceptation » du point.

## Sortie

Pour chaque point couvert, indique dans le plan ce que les tests couvrent.
Fais un seul commit par point, avec le trailer `Acceptation: <point>`. Il
touche uniquement les chemins d'acceptation du projet. Si un test est
confirmé faux après un signalement du dev, corrige-le dans un nouveau
commit marqué avec le même point.
Écris un trailer `Acceptation:` par pas, avec un seul id.

Pour un point impossible à tester à l'avance, ajoute cette ligne dans le
plan. La raison est obligatoire.

```markdown
- _Acceptation._ Non testable à l'avance : <raison>.
```

Pour une étape acceptation lancée par la boucle du daemon, écris dans la page
`<namespace>/acceptation-handoff/<task>` un seul bloc balisé `json` au format
`aid-handoff/1`. À chaque reprise, remplace le bloc précédent avec le
contrôle de révision de la page. Utilise `pass` pour une livraison, ou
`fail` si tu t'arrêtes, avec `arret` contenant `categorie`
(`test_faux`, `conception`, `perimetre` ou `environnement`) et `question`.
Renseigne la liste `points`. Le daemon renseigne les faits Git, les mesures et l'agent. Pour un point
`non_testable`, ajoute le champ `raison` dans son entrée.

```json
{
  "schema": "aid-handoff/1",
  "outcome": "pass",
  "points": [{ "point": "74.3", "etat": "couvert" }]
}
```

## Ne fais pas

N'écris jamais de code de production.
