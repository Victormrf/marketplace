"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEMO_STORES = void 0;
/** Fixed ids: running the job again finds the records it already created. */
function demoId(kind, index) {
    return `de300000-${kind}-4000-8000-${String(index).padStart(12, "0")}`;
}
function product(index, data) {
    return Object.assign({ id: demoId("0003", index), inventoryId: demoId("0004", index), movementId: demoId("0005", index), reference: `DEMO-${String(index).padStart(3, "0")}` }, data);
}
/** Fictional stores and products of the public demonstration. */
exports.DEMO_STORES = [
    {
        id: demoId("0002", 1),
        userId: demoId("0001", 1),
        userName: "Equipe Vila Moringa",
        email: "vila-moringa@demo.invalid",
        storeName: "Vila Moringa Casa e Papel",
        description: "Loja fictícia de demonstração com itens para casa, leitura e escritório.",
        products: [
            product(1, {
                name: "Luminária de mesa articulada",
                description: "Braço ajustável em três posições, luz branca neutra e base antiderrapante.",
                priceInCents: 12990,
                category: "OFFICE",
                stock: 25,
            }),
            product(2, {
                name: "Caderno pontilhado A5",
                description: "Capa dura, 160 páginas de papel 90 g e fita marcadora de página.",
                priceInCents: 3990,
                category: "OFFICE",
                stock: 80,
            }),
            product(3, {
                name: "Guia ilustrado de hortas em casa",
                description: "Do plantio à colheita em vasos e canteiros pequenos, com calendário por estação.",
                priceInCents: 5490,
                category: "BOOKS",
                stock: 40,
            }),
            product(4, {
                name: "Estante modular de madeira",
                description: "Quatro prateleiras em pinus de reflorestamento, 80 cm de largura e montagem simples.",
                priceInCents: 45900,
                category: "FURNITURE",
                stock: 8,
            }),
            product(5, {
                name: "Kit de sabonetes artesanais",
                description: "Quatro sabonetes vegetais de 90 g: lavanda, capim-limão, aveia e argila.",
                priceInCents: 4490,
                category: "BEAUTY",
                stock: 50,
            }),
            product(6, {
                name: "Blocos de montar em madeira",
                description: "Cinquenta peças coloridas com tinta atóxica, indicadas a partir de 3 anos.",
                priceInCents: 8990,
                category: "TOYS",
                stock: 30,
            }),
        ],
    },
    {
        id: demoId("0002", 2),
        userId: demoId("0001", 2),
        userName: "Equipe Rota do Cerrado",
        email: "rota-do-cerrado@demo.invalid",
        storeName: "Rota do Cerrado Esporte e Tecnologia",
        description: "Loja fictícia de demonstração com itens para esporte, tecnologia e pets.",
        products: [
            product(7, {
                name: "Garrafa térmica de 750 ml",
                description: "Aço inoxidável com parede dupla; mantém a bebida gelada por até 18 horas.",
                priceInCents: 9990,
                category: "SPORTS",
                stock: 60,
            }),
            product(8, {
                name: "Tapete de yoga antiderrapante",
                description: "Espessura de 6 mm, textura nos dois lados e alça para transporte.",
                priceInCents: 11990,
                category: "SPORTS",
                stock: 35,
            }),
            product(9, {
                name: "Camiseta de algodão unissex",
                description: "Malha penteada, modelagem reta e gola reforçada, na cor verde-musgo.",
                priceInCents: 6990,
                category: "CLOTHING",
                stock: 70,
            }),
            product(10, {
                name: "Fone de ouvido sem fio",
                description: "Conexão Bluetooth, estojo carregador e até 24 horas de uso somadas.",
                priceInCents: 18990,
                category: "ELECTRONICS",
                stock: 20,
            }),
            product(11, {
                name: "Suporte ajustável para tablet",
                description: "Alumínio dobrável com apoio de silicone, para telas de 7 a 13 polegadas.",
                priceInCents: 7990,
                category: "SMARTPHONES_TABLETS",
                stock: 45,
            }),
            product(12, {
                name: "Cama lavável para cães e gatos",
                description: "Tamanho médio, enchimento macio e capa removível com zíper.",
                priceInCents: 14990,
                category: "PETS",
                stock: 15,
            }),
        ],
    },
];
