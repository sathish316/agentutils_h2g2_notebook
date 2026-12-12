# Tea basics: leaves, water and time

> [!NOTE]
> This is a **dummy notebook** for testing H2G2 locally. The facts are simplified and the references point to example.com.

A cup of tea is decided by three things you control: how much leaf you use, how hot the water is, and how long the leaves steep [@dummy-tea-guide]. Change one and the cup changes.

## The three variables

| Variable | Too little | Too much |
|---|---|---|
| Leaf | Thin, watery | Heavy, astringent |
| Water temperature | Flat, under-extracted | Bitter (for delicate teas) |
| Time | Weak | Bitter and drying |

```mermaid title="What goes into the cup"
flowchart LR
  L[Leaf amount] --> C((Cup))
  W[Water temperature] --> C
  T[Steeping time] --> C
```

## A starting recipe

A simple starting point is 2 g of leaf per 200 ml of water, then adjust by taste [@dummy-steeping-chart].

```python run title="Scale the recipe"
grams_per_ml = 2 / 200
for ml in (150, 200, 300, 500):
    print(f"{ml} ml -> {ml * grams_per_ml:.1f} g of leaf")
```

> [!EXERCISE] Try it
> Brew the same tea twice, changing only the steeping time. Note which cup you prefer.

## Key takeaways

- Leaf, water temperature and time decide the cup.
- Change one variable at a time when you adjust a recipe.
