"""Centre de tri des tickets : décor Blender exporté en glTF pour la page web.

Le décor vit dans sa propre scène (`TriageCenter`) ; toutes les données créées
portent le préfixe `TC_`, rien d'autre dans le fichier Blender n'est modifié.

La page web ne connaît que des noms :
  - `TC_proto_ticket`, `TC_proto_deploy`, `TC_proto_runbook` : géométries clonées par ticket,
    deploy et runbook
  - `TC_gantry_beam`, `TC_diverter_arm`, `TC_belt_*_surface` : pièces animées
  - `TC_anchor_*` : repères vides qui donnent le tracé (file, scan, voies, deploys)
Déplacer une pièce ou un repère dans Blender puis réexporter suffit à changer
la mise en page côté web.

Via le MCP Blender :
    ns = {"__name__": "tc"}; exec(open(".../build_scene.py").read(), ns)
    ns["build"](); ns["export"](".../public/assets/triage-center.glb")
En ligne de commande :
    blender --background --python build_scene.py -- <sortie.glb>
"""
import math
import sys

import bmesh
import bpy
from mathutils import Matrix, Vector

SCENE = "TriageCenter"
P = "TC_"

BELT_TOP = 0.60          # hauteur de la surface du tapis
BELT_HALF = 8.5          # demi-longueur du tapis principal
SCAN_X = -2.5            # position du portique
DIVERT = Vector((1.4, 0.0))                      # point d'aiguillage sur l'axe du tapis
SIDE_ANGLE = math.radians(-35)                   # voie latérale, vers la caméra
SIDE_DIR = Vector((math.cos(SIDE_ANGLE), math.sin(SIDE_ANGLE)))
RUNBOOK_Y = 2.3          # étagère des runbooks, derrière la file d'attente
RUNBOOK_Z = 1.27
DEPLOY_Y = 4.0           # mur des deploys, en arrière-plan
DEPLOY_Z = 3.2           # assez haut pour que le portique ne masque aucun bloc


# ---------------------------------------------------------------- matériaux
def material(name, color, rough=0.5, metal=0.0, emit=None, strength=0.0, alpha=1.0):
    mat = bpy.data.materials.get(P + name) or bpy.data.materials.new(P + name)
    if not mat.node_tree:
        mat.use_nodes = True
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = (*color, 1.0)
    bsdf.inputs["Roughness"].default_value = rough
    bsdf.inputs["Metallic"].default_value = metal
    bsdf.inputs["Emission Color"].default_value = (*(emit or (0, 0, 0)), 1.0)
    bsdf.inputs["Emission Strength"].default_value = strength
    bsdf.inputs["Alpha"].default_value = alpha
    if alpha < 1.0:
        mat.surface_render_method = "BLENDED"
    mat.diffuse_color = (*(emit or color), alpha)   # couleur en vue solide
    return mat


def materials():
    cyan = (0.10, 0.75, 1.0)
    return {
        "floor": material("floor", (0.012, 0.014, 0.020), rough=0.55, metal=0.2),
        "frame": material("frame", (0.045, 0.050, 0.065), rough=0.45, metal=0.8),
        "belt": material("belt", (0.020, 0.022, 0.028), rough=0.9),
        "glow": material("glow_cyan", (0, 0, 0), emit=cyan, strength=2.0),
        "amber": material("glow_amber", (0, 0, 0), emit=(1.0, 0.5, 0.08), strength=1.8),
        "beam": material("beam", (0, 0, 0), emit=cyan, strength=6.0, alpha=0.35),
        "ticket": material("ticket", (0.17, 0.175, 0.19), rough=0.85),
        "deploy": material("deploy", (0.03, 0.04, 0.07), rough=0.3, metal=0.6,
                           emit=(0.15, 0.3, 0.6), strength=0.3),
        "runbook": material("runbook", (0.03, 0.06, 0.05), rough=0.35, metal=0.5,
                            emit=(0.1, 0.55, 0.4), strength=0.25),
    }


# ---------------------------------------------------------------- géométrie
def add_object(scene, name, mesh, mat, loc, rot_z=0.0):
    obj = bpy.data.objects.new(P + name, mesh)
    obj.location = loc
    obj.rotation_euler = (0.0, 0.0, rot_z)
    if mesh is not None and mat is not None:
        mesh.materials.append(mat)
    scene.collection.objects.link(obj)
    return obj


def box(scene, name, size, loc, mat, rot_z=0.0, bevel=0.0, origin=(0, 0, 0)):
    """Boîte de dimensions `size`. `origin` décale la géométrie par rapport au pivot."""
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    for v in bm.verts:
        v.co = Vector((v.co.x * size[0], v.co.y * size[1], v.co.z * size[2])) + Vector(origin)
    if bevel:
        bmesh.ops.bevel(bm, geom=bm.edges[:], offset=bevel, segments=3,
                        profile=0.5, affect="EDGES")
    mesh = bpy.data.meshes.new(P + name)
    bm.to_mesh(mesh)
    bm.free()
    return add_object(scene, name, mesh, mat, loc, rot_z)


def roller(scene, name, radius, length, loc, mat, rot_z=0.0):
    """Rouleau couché en travers du tapis (axe local Y)."""
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, segments=28, radius1=radius, radius2=radius, depth=length)
    bmesh.ops.rotate(bm, verts=bm.verts, cent=(0, 0, 0), matrix=Matrix.Rotation(math.pi / 2, 3, "X"))
    mesh = bpy.data.meshes.new(P + name)
    bm.to_mesh(mesh)
    bm.free()
    return add_object(scene, name, mesh, mat, loc, rot_z)


def plane(scene, name, size, loc, mat, rot_z=0.0, vertical=False):
    """Plan avec UV : u le long de la longueur (0..1), v en travers."""
    hx, hy = size[0] / 2, size[1] / 2
    if vertical:   # plan debout, perpendiculaire à X (rideau du portique)
        corners = [(0, -hx, -hy), (0, hx, -hy), (0, hx, hy), (0, -hx, hy)]
    else:
        corners = [(-hx, -hy, 0), (hx, -hy, 0), (hx, hy, 0), (-hx, hy, 0)]
    bm = bmesh.new()
    face = bm.faces.new([bm.verts.new(c) for c in corners])
    uv = bm.loops.layers.uv.new("UVMap")
    for loop, co in zip(face.loops, [(0, 0), (1, 0), (1, 1), (0, 1)]):
        loop[uv].uv = co
    mesh = bpy.data.meshes.new(P + name)
    bm.to_mesh(mesh)
    bm.free()
    return add_object(scene, name, mesh, mat, loc, rot_z)


def anchor(scene, name, loc):
    obj = add_object(scene, "anchor_" + name, None, None, loc)
    obj.empty_display_type = "SPHERE"
    obj.empty_display_size = 0.12
    return obj


def side_point(t, z=BELT_TOP, offset=0.0):
    """Point à la distance `t` de l'aiguillage le long de la voie latérale."""
    normal = Vector((-SIDE_DIR.y, SIDE_DIR.x))
    p = DIVERT + SIDE_DIR * t + normal * offset
    return (p.x, p.y, z)


# ---------------------------------------------------------------- scène
def reset_scene():
    scene = bpy.data.scenes.get(SCENE) or bpy.data.scenes.new(SCENE)
    for obj in list(scene.collection.all_objects):
        data = obj.data
        bpy.data.objects.remove(obj, do_unlink=True)
        if data is not None and data.users == 0:
            getattr(bpy.data, {"MESH": "meshes", "CAMERA": "cameras",
                               "LIGHT": "lights"}[data.id_type]).remove(data)
    return scene


def build():
    scene = reset_scene()
    m = materials()
    L = BELT_HALF * 2

    plane(scene, "floor", (60, 60), (0, 0, 0), m["floor"])

    # Tapis principal
    box(scene, "belt_main_body", (L, 1.7, 0.22), (0, 0, BELT_TOP - 0.12), m["frame"], bevel=0.02)
    plane(scene, "belt_main_surface", (L, 1.44), (0, 0, BELT_TOP + 0.002), m["belt"])
    for i, x in enumerate((-8, -4, 0, 4, 8)):
        box(scene, f"belt_main_leg_{i}", (0.14, 1.5, 0.37), (x, 0, 0.185), m["frame"])
    # Rouleaux d'extrémité, et rouleaux porteurs visibles sous le tapis
    for name, x in (("in", -BELT_HALF), ("out", BELT_HALF)):
        roller(scene, f"belt_main_roller_{name}", 0.12, 1.56, (x, 0, BELT_TOP - 0.115), m["frame"])
        roller(scene, f"belt_main_roller_{name}_glow", 0.125, 0.04, (x, -0.8, BELT_TOP - 0.115), m["glow"])
    for i in range(16):
        roller(scene, f"belt_main_idler_{i}", 0.05, 1.5, (-7.5 + i, 0, BELT_TOP - 0.3), m["frame"])
    # Rails : celui de devant s'interrompt à l'embranchement de la voie latérale
    rails = [("back", -BELT_HALF, BELT_HALF, 0.8),
             ("front_in", -BELT_HALF, 1.1, -0.8), ("front_out", 4.0, BELT_HALF, -0.8)]
    for name, x0, x1, y in rails:
        mid, length = (x0 + x1) / 2, x1 - x0
        box(scene, f"rail_{name}", (length, 0.07, 0.12), (mid, y, BELT_TOP + 0.07), m["frame"])
        box(scene, f"rail_{name}_glow", (length, 0.025, 0.025), (mid, y, BELT_TOP + 0.14), m["glow"])

    # Voie latérale (demandes de fonctionnalité)
    box(scene, "belt_side_body", (5.8, 1.7, 0.22), side_point(3.7, BELT_TOP - 0.13),
        m["frame"], rot_z=SIDE_ANGLE, bevel=0.02)
    plane(scene, "belt_side_surface", (5.4, 1.44), side_point(3.9, BELT_TOP - 0.008),
          m["belt"], rot_z=SIDE_ANGLE)
    for i, t in enumerate((3.0, 6.2)):
        box(scene, f"belt_side_leg_{i}", (0.14, 1.5, 0.36), side_point(t, 0.18),
            m["frame"], rot_z=SIDE_ANGLE)
    for name, off, t0, t1 in (("side_back", 0.8, 2.55, 6.6), ("side_front", -0.8, 0.25, 6.6)):
        mid, length = (t0 + t1) / 2, t1 - t0
        box(scene, f"rail_{name}", (length, 0.07, 0.12),
            side_point(mid, BELT_TOP + 0.06, off), m["frame"], rot_z=SIDE_ANGLE)
        box(scene, f"rail_{name}_glow", (length, 0.025, 0.025),
            side_point(mid, BELT_TOP + 0.13, off), m["amber"], rot_z=SIDE_ANGLE)

    roller(scene, "belt_side_roller", 0.12, 1.56, side_point(6.6, BELT_TOP - 0.125), m["frame"], rot_z=SIDE_ANGLE)

    # Aiguillage : bras articulé sur le rail arrière, pivot à son extrémité.
    # Rotation Z = 0 : rangé le long du rail ; SIDE_ANGLE : en travers du tapis.
    hinge = (1.07, 0.8, BELT_TOP + 0.22)
    arm = box(scene, "diverter_arm", (2.6, 0.08, 0.2), hinge, m["frame"], origin=(1.3, 0, 0))
    glow = box(scene, "diverter_arm_glow", (2.5, 0.1, 0.05), (0, 0, 0), m["amber"], origin=(1.3, 0, 0))
    glow.parent = arm
    box(scene, "diverter_hinge", (0.22, 0.22, 0.5), (hinge[0], hinge[1], BELT_TOP + 0.2),
        m["frame"], bevel=0.03)

    # Portique de scan
    for side, y in (("back", 1.05), ("front", -1.05)):
        box(scene, f"gantry_post_{side}", (0.2, 0.2, 2.6), (SCAN_X, y, 1.3), m["frame"], bevel=0.02)
        box(scene, f"gantry_post_{side}_glow", (0.05, 0.03, 1.8),
            (SCAN_X, y * 0.9, BELT_TOP + 0.95), m["glow"])
    box(scene, "gantry_top", (0.36, 2.5, 0.24), (SCAN_X, 0, 2.6), m["frame"], bevel=0.03)
    box(scene, "gantry_top_glow", (0.05, 1.9, 0.03), (SCAN_X, 0, 2.47), m["glow"])
    box(scene, "gantry_head", (0.6, 0.9, 0.3), (SCAN_X, 0, 2.86), m["frame"], bevel=0.05)
    beam_h = 2.47 - BELT_TOP
    plane(scene, "gantry_beam", (1.9, beam_h), (SCAN_X, 0, BELT_TOP + beam_h / 2),
          m["beam"], vertical=True)

    # Mur des deploys en arrière-plan
    rack_z = DEPLOY_Z - 0.9
    box(scene, "deploy_rack", (15.5, 0.5, 0.14), (0, DEPLOY_Y, rack_z), m["frame"], bevel=0.02)
    box(scene, "deploy_rack_glow", (15.5, 0.03, 0.03), (0, DEPLOY_Y - 0.25, rack_z - 0.07), m["glow"])
    for i, x in enumerate((-7.5, 0, 7.5)):
        box(scene, f"deploy_rack_leg_{i}", (0.16, 0.3, rack_z), (x, DEPLOY_Y, rack_z / 2), m["frame"])

    # Étagère des runbooks : l'agent vient y lire les procédures
    box(scene, "runbook_rack", (4.6, 0.34, 0.1), (-5.6, RUNBOOK_Y, RUNBOOK_Z - 0.53), m["frame"], bevel=0.02)
    box(scene, "runbook_rack_glow", (4.6, 0.03, 0.03), (-5.6, RUNBOOK_Y - 0.17, RUNBOOK_Z - 0.55), m["glow"])
    for i, x in enumerate((-7.6, -3.6)):
        box(scene, f"runbook_rack_leg_{i}", (0.12, 0.24, RUNBOOK_Z - 0.58), (x, RUNBOOK_Y, (RUNBOOK_Z - 0.58) / 2), m["frame"])

    # Prototypes clonés par la page (un cube par ticket, un bloc par deploy, une tablette par runbook)
    box(scene, "proto_ticket", (0.7, 0.7, 0.7), (-3.9, 0, BELT_TOP + 0.35), m["ticket"], bevel=0.045)
    box(scene, "proto_deploy", (2.6, 0.36, 1.4), (-6, DEPLOY_Y, DEPLOY_Z), m["deploy"], bevel=0.05)
    box(scene, "proto_runbook", (1.3, 0.18, 0.9), (-7.0, RUNBOOK_Y, RUNBOOK_Z), m["runbook"], bevel=0.04)

    # Repères lus par la page (posés sur la surface du tapis)
    for name, loc in {
        "spawn": (-BELT_HALF - 1.2, 0, BELT_TOP),
        "queue_tail": (-7.7, 0, BELT_TOP),
        "queue_head": (-3.9, 0, BELT_TOP),
        "scan": (SCAN_X, 0, BELT_TOP),
        "label": (-0.9, 0, BELT_TOP),
        "divert": (DIVERT.x, DIVERT.y, BELT_TOP),
        "main_a": (3.4, 0, BELT_TOP),
        "main_b": (7.9, 0, BELT_TOP),
        "side_a": side_point(2.4),
        "side_b": side_point(6.1),
        "deploy_a": (-6, DEPLOY_Y, DEPLOY_Z),
        "deploy_b": (6, DEPLOY_Y, DEPLOY_Z),
        "runbook_a": (-7.0, RUNBOOK_Y, RUNBOOK_Z),
        "runbook_b": (-4.2, RUNBOOK_Y, RUNBOOK_Z),
        "agent_home": (SCAN_X, -0.9, 3.3),        # où l'agent se tient quand il veille
    }.items():
        anchor(scene, name, loc)

    preview(scene, m)
    return scene


def preview(scene, m):
    """Habillage pour regarder la scène dans Blender ; jamais exporté."""
    proto = bpy.data.objects[P + "proto_ticket"]
    for i in range(1, 5):
        add_object(scene, f"preview_ticket_{i}", proto.data, None,
                   (proto.location.x - 0.95 * i, 0, proto.location.z))
    block = bpy.data.objects[P + "proto_deploy"]
    for i in range(1, 5):
        add_object(scene, f"preview_deploy_{i}", block.data, None,
                   (block.location.x + 3 * i, DEPLOY_Y, DEPLOY_Z))
    tablet = bpy.data.objects[P + "proto_runbook"]
    for i in range(1, 3):
        add_object(scene, f"preview_runbook_{i}", tablet.data, None,
                   (tablet.location.x + 1.4 * i, RUNBOOK_Y, RUNBOOK_Z))

    cam = add_object(scene, "preview_camera", bpy.data.cameras.new(P + "camera"), None, (0.4, -17.5, 9.6))
    cam.data.lens = 40
    cam.rotation_euler = (Vector((0.4, 1.2, 1.0)) - cam.location).to_track_quat("-Z", "Y").to_euler()
    scene.camera = cam

    for name, loc, energy, size in (("key", (-3, -5, 8), 900, 8), ("back", (4, 8, 6), 500, 10)):
        data = bpy.data.lights.new(P + "light_" + name, "AREA")
        data.energy, data.size, data.color = energy, size, (0.75, 0.85, 1.0)
        light = add_object(scene, "preview_light_" + name, data, None, loc)
        light.rotation_euler = (Vector((0, 0, 0.6)) - light.location).to_track_quat("-Z", "Y").to_euler()

    world = bpy.data.worlds.get(P + "world") or bpy.data.worlds.new(P + "world")
    if not world.node_tree:
        world.use_nodes = True
    background = next(n for n in world.node_tree.nodes if n.type == "BACKGROUND")
    background.inputs["Color"].default_value = (0.004, 0.005, 0.009, 1.0)
    scene.world = world
    scene.render.resolution_x, scene.render.resolution_y = 1920, 1080


def export(path):
    """Exporte le décor en GLB, sans l'habillage `preview_*`."""
    scene = bpy.data.scenes[SCENE]
    layer = scene.view_layers[0]
    # Avec une fenêtre (Blender ouvert), on l'amène sur la scène ; en ligne de commande il n'y en a pas.
    window = bpy.context.window or next(iter(bpy.context.window_manager.windows), None)
    override = {"scene": scene, "view_layer": layer}
    if window:
        window.scene = scene
        override["window"] = window
    for obj in scene.collection.all_objects:
        obj.select_set(not obj.name.startswith(P + "preview_"), view_layer=layer)
    with bpy.context.temp_override(**override):
        bpy.ops.export_scene.gltf(
            filepath=path, export_format="GLB", export_apply=True,
            use_selection=True, use_active_scene=True,   # sinon les autres scènes du fichier suivent
            export_yup=True, export_cameras=False, export_lights=False, export_animations=False,
        )
    for obj in scene.collection.all_objects:
        obj.select_set(False, view_layer=layer)
    return path


if __name__ == "__main__":
    out = sys.argv[sys.argv.index("--") + 1] if "--" in sys.argv else "triage-center.glb"
    build()
    print("exporté :", export(out))
